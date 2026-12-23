// The janitor against the slot database, as dozor_app and dozor_system with the grants that exist: every rule at its boundary (a row
// exactly at the cutoff stays, one millisecond older goes), what the engine and the heartbeat sweep still read is kept, a second run
// changes nothing, a second worker neither waits nor does anything twice. Audit rows (T-329): the janitor writes one per incident it
// closes and per purge step that deleted something (actor and source system); technical retention writes none; the audit prune deletes
// only what is older than 365 days and keeps the memory of a traffic suggestion. The triggers and column grants of 0004-19 are tested
// here, as the roles meet them.
// Times are taken from the clock of the database; cutoffs are passed to the steps explicitly, so the cases do not depend on the hour.
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { encrypt } from '@dozor/crypto/envelope';
import { parseKeyring } from '@dozor/crypto/keyring';
import { Secret } from '@dozor/crypto/redact';
import { uuidv7 } from '@dozor/database/client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SNAPSHOT_SQL } from '../../checks/heartbeat/sweep.ts';
import { type App, appDatabase, type Company, createCompany, OWNER_URL, type System, systemDatabase } from '../../integration/support.ts';
import { silentLogger } from '../../logger.ts';
import { Janitor, type JanitorDatabases, janitorDatabases } from './janitor.ts';
import { ANSWERED_JANITOR_PARAMS, ARCHIVED_ENV_PURGE_AFTER_MS, AUDIT_LOG_RETENTION_MS, DAY_MS, ENDED_TOKENS_RETENTION_MS } from './params.ts';
import {
  ACCOUNT_TOKEN_TABLES,
  type AccountTokenTable,
  ARCHIVED_ENVS_SQL,
  AUDIT_ARCHIVED_ENV_PURGED,
  AUDIT_INCIDENT_CLOSED,
  CLOCK_SQL,
  COMPANIES_SQL,
  ORPHANS_SQL,
  TRAFFIC_DEP_ACTION,
  TRAFFIC_DEP_OBJECT,
} from './statements.ts';
import {
  closeOrphanPage,
  closeOrphans,
  closeOverAge,
  companyLifecycle,
  pruneAccountIdempotencyKeys,
  pruneAccountTokens,
  pruneAckTokens,
  pruneAuditLog,
  pruneHeartbeatRuns,
  pruneIdempotencyKeys,
  pruneInvites,
  pruneOutbox,
  pruneRounds,
  purgeArchivedEnv,
  type Query,
} from './tasks.ts';

const keyring = parseKeyring(`k1:active:${randomBytes(32).toString('base64')}`);
const MIN = 60_000;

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

const tenant = <T>(c: Company, fn: (query: Query) => Promise<T>): Promise<T> => app.tenant(c.orgId, ({ query }) => fn(query));
const dbNow = (c: Company): Promise<number> =>
  tenant(c, async (q) => {
    const at = (await q(CLOCK_SQL))[0]?.['now_at'];
    if (!(at instanceof Date)) throw new Error('no clock');
    return at.getTime();
  });
const d = (ms: number): Date => new Date(ms);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** Resolves with the value, or rejects when the promise is still pending after `ms` (a statement that waits for a lock). */
const within = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  Promise.race([promise, sleep(ms).then(() => Promise.reject(new Error(`still waiting after ${String(ms)} ms`)))]);

function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const auditCount = (c: Company): Promise<number> => tenant(c, async (q) => Number((await q('SELECT count(*)::int AS n FROM audit_log'))[0]?.['n']));
// T-378: the notify rows; a closing writes no message, only its realtime event (realtimeOf)
const outboxCount = (c: Company): Promise<number> =>
  tenant(c, async (q) => Number((await q("SELECT count(*)::int AS n FROM outbox WHERE kind <> 'realtime'"))[0]?.['n']));
const realtimeOf = (c: Company): Promise<unknown[]> =>
  tenant(c, async (q) => (await q("SELECT payload->'event' AS event FROM outbox WHERE kind = 'realtime' ORDER BY id")).map((r) => r['event']));
/** The audit rows the janitor wrote in the company (T-329), oldest first. */
const janitorAudit = (c: Company): Promise<Record<string, unknown>[]> =>
  tenant(c, (q) =>
    q('SELECT actor_type, actor_id, action, object_type, object_id, env_id, diff, source FROM audit_log WHERE org_id = $1 AND action IN ($2, $3) ORDER BY at, id', [
      c.orgId,
      AUDIT_INCIDENT_CLOSED,
      AUDIT_ARCHIVED_ENV_PURGED,
    ]),
  );
const closingAudit = (c: Company, incident: string, reason: 'orphaned' | 'max_open', envId = c.envId) => ({
  actor_type: 'system',
  actor_id: null,
  action: 'janitor.incident_close',
  object_type: 'incident',
  object_id: incident,
  env_id: envId,
  diff: { before: { status: 'triggered' }, after: { status: 'resolved' }, reason },
  source: 'system',
});
const purgeAudit = (envId: string, secretValues: number, deploys: number) => ({
  actor_type: 'system',
  actor_id: null,
  action: 'janitor.archived_env_purge',
  object_type: 'environment',
  object_id: envId,
  env_id: envId,
  diff: { deleted: { secret_values: secretValues, deploys } },
  source: 'system',
});

interface PgClient {
  connect(): Promise<void>;
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  end(): Promise<void>;
}
/**
 * What the roles of the services may not write: the time of an audit row and the state and age of an outbox row (the database sets them).
 * The owner lifts FORCE row level security inside its own transaction, as a migration does (migration.cjs withoutForce).
 */
async function asOwner(table: 'audit_log' | 'outbox', statements: readonly (readonly [string, readonly unknown[]])[]): Promise<void> {
  const load = createRequire(join(import.meta.dirname, '..', '..', '..', '..', '..', 'packages', 'database', 'package.json'));
  const { Client } = load('pg') as { Client: new (options: { connectionString: string }) => PgClient };
  const client = new Client({ connectionString: OWNER_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
    for (const [sql, values] of statements) await client.query(sql, [...values]);
    await client.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

const SNAPSHOT = JSON.stringify({ policyId: 'admins', version: 0, repeatTimes: 0, repeatPauseMin: 15, levels: [{ delayMin: 0, targets: [] }] });

/** An open check incident with the given start and last failing round. */
async function openIncident(c: Company, checkId: string, envId: string, startedAt: number, lastAlertAt: number): Promise<string> {
  const id = uuidv7();
  await tenant(c, (q) =>
    q(
      `INSERT INTO incidents (org_id, id, number, kind, env_id, root_check_id, root_service_id, severity, status, title, started_at,
         last_alert_at, last_step_at, last_notified_at, escalate_at, escalation_policy_snapshot, opened_round_at)
       VALUES ($1, $2, (SELECT coalesce(max(number), 0) + 1 FROM incidents WHERE org_id = $1), 'check', $3, $4, $5, 'critical', 'triggered',
         'gateway', $6, $7, $6, $6, $8, $9::jsonb, $6)`,
      [c.orgId, id, envId, checkId, c.serviceId, d(startedAt), d(lastAlertAt), d(lastAlertAt + 5 * MIN), SNAPSHOT],
    ),
  );
  return id;
}

interface IncidentState {
  readonly status: string;
  readonly resolvedAt: number | null;
  readonly escalateAt: number | null;
  readonly closedRoundAt: number | null;
  readonly events: readonly { readonly type: string; readonly actor: unknown; readonly data: unknown }[];
}
async function incidentState(c: Company, id: string): Promise<IncidentState> {
  return tenant(c, async (q) => {
    const row = (await q('SELECT status, resolved_at, escalate_at, closed_round_at FROM incidents WHERE org_id = $1 AND id = $2', [c.orgId, id]))[0];
    const events = await q('SELECT type, actor_id, data FROM incident_events WHERE org_id = $1 AND incident_id = $2 ORDER BY at, id', [c.orgId, id]);
    const t = (v: unknown): number | null => (v instanceof Date ? v.getTime() : null);
    return {
      status: String(row?.['status']),
      resolvedAt: t(row?.['resolved_at']),
      escalateAt: t(row?.['escalate_at']),
      closedRoundAt: t(row?.['closed_round_at']),
      events: events.map((e) => ({ type: String(e['type']), actor: e['actor_id'], data: e['data'] })),
    };
  });
}

const orphanInput = (at: number) => ({ at, orphanDays: 7, ackOnResolve: 'leave_null' as const, limit: 100, newId: uuidv7, realtime: silentLogger });

describe('orphaned incidents (BUSINESS_LOGIC 4: closed after 7 days)', () => {
  it('closes the incident of a deleted check exactly 7 days after its last sign, keeps one a millisecond younger and one of a live check', async () => {
    const c = await createCompany(app, 3);
    const [gone, young, live] = c.checkIds as [string, string, string];
    const at = await dbNow(c);
    const old = await openIncident(c, gone, c.envId, at - 9 * DAY_MS, at - 7 * DAY_MS);
    const inside = await openIncident(c, young, c.envId, at - 9 * DAY_MS, at - 7 * DAY_MS + 1);
    const running = await openIncident(c, live, c.envId, at - 30 * DAY_MS, at - 30 * DAY_MS);
    await tenant(c, (q) => q('DELETE FROM checks WHERE org_id = $1 AND id = ANY ($2::uuid[])', [c.orgId, [gone, young]]));
    const [audit, outbox] = [await auditCount(c), await outboxCount(c)];

    expect(await tenant(c, (q) => closeOrphans(q, c.orgId, orphanInput(at)))).toEqual({ closed: 1, corruptIds: [], read: 1 });
    expect(await incidentState(c, old)).toEqual({
      status: 'resolved',
      resolvedAt: at,
      escalateAt: null,
      closedRoundAt: null,
      events: [{ type: 'resolved', actor: null, data: { reason: 'orphaned', mttrMs: 9 * DAY_MS } }],
    });
    expect((await incidentState(c, inside)).status).toBe('triggered');
    expect((await incidentState(c, running)).status).toBe('triggered');
    // no recovery message; one audit row of the janitor, actor and source system (T-329, Q-62 item 5)
    expect([await auditCount(c), await outboxCount(c)]).toEqual([audit + 1, outbox]);
    expect(await janitorAudit(c)).toEqual([closingAudit(c, old, 'orphaned')]);
    // T-378: the panel hears of the closing once, with the stored number, at the janitor's clock
    const numberOf = async (id: string): Promise<unknown> => (await tenant(c, (q) => q('SELECT number FROM incidents WHERE id = $1', [id])))[0]?.['number'];
    const resolved = async (id: string, ms: number) => ({
      type: 'incident.resolved',
      org_id: c.orgId,
      env_id: c.envId,
      at: new Date(ms).toISOString(),
      data: { incident_id: id, number: await numberOf(id), status: 'resolved', severity: 'critical' },
    });
    expect(await realtimeOf(c)).toEqual([await resolved(old, at)]);

    // a second run (or a second worker after the first committed) changes nothing
    expect(await tenant(c, (q) => closeOrphans(q, c.orgId, orphanInput(at)))).toEqual({ closed: 0, corruptIds: [], read: 0 });
    expect((await incidentState(c, old)).events).toHaveLength(1);
    expect(await realtimeOf(c)).toHaveLength(1);
    expect(await auditCount(c)).toBe(audit + 1);
    // the younger one goes once its 7 days are full
    expect(await tenant(c, (q) => closeOrphans(q, c.orgId, orphanInput(at + 1)))).toMatchObject({ closed: 1 });
    expect((await incidentState(c, inside)).status).toBe('resolved');
    expect(await realtimeOf(c)).toEqual([await resolved(old, at), await resolved(inside, at + 1)]);
    expect(await janitorAudit(c)).toEqual([closingAudit(c, old, 'orphaned'), closingAudit(c, inside, 'orphaned')]);
  });

  it('counts a switched-off service from the round cursor of the check (its last round), and closes on that round clock', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0] ?? '';
    const at = await dbNow(c);
    // the service is switched off in disabledEnvId (createCompany): the check no longer runs there
    const id = await openIncident(c, check, c.disabledEnvId, at - 20 * DAY_MS, at - 20 * DAY_MS);
    await tenant(c, (q) =>
      q('INSERT INTO round_cursors (org_id, check_id, env_id, last_round_at) VALUES ($1, $2, $3, $4)', [c.orgId, check, c.disabledEnvId, d(at - 7 * DAY_MS + 1)]),
    );
    expect(await tenant(c, (q) => closeOrphans(q, c.orgId, orphanInput(at)))).toMatchObject({ closed: 0 });
    await tenant(c, (q) =>
      q('UPDATE round_cursors SET last_round_at = $4 WHERE org_id = $1 AND check_id = $2 AND env_id = $3', [c.orgId, check, c.disabledEnvId, d(at - 7 * DAY_MS)]),
    );
    expect(await tenant(c, (q) => closeOrphans(q, c.orgId, orphanInput(at)))).toMatchObject({ closed: 1 });
    expect(await incidentState(c, id)).toMatchObject({ status: 'resolved', closedRoundAt: at - 7 * DAY_MS });
  });

  it('keeps an old incident open when the audit says the check changed recently (the deletion is the last sign), and leaves the audit as it was', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0] ?? '';
    const at = await dbNow(c);
    const id = await openIncident(c, check, c.envId, at - 40 * DAY_MS, at - 40 * DAY_MS);
    await tenant(c, async (q) => {
      await q('DELETE FROM checks WHERE org_id = $1 AND id = $2', [c.orgId, check]);
      await q(
        `INSERT INTO audit_log (org_id, id, actor_type, actor_id, action, object_type, object_id, diff, source)
         VALUES ($1, $2, 'system', NULL, 'checks.delete', 'check', $3, '{}'::jsonb, 'api')`,
        [c.orgId, uuidv7(), check],
      );
    });
    const audit = await auditCount(c);
    const later = await dbNow(c);
    expect(await tenant(c, (q) => closeOrphans(q, c.orgId, orphanInput(later)))).toMatchObject({ closed: 0, read: 0 });
    expect((await incidentState(c, id)).status).toBe('triggered');
    expect(await auditCount(c)).toBe(audit);
  });

  it('two workers: the second skips the incident the first holds without waiting, and it is closed once', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0] ?? '';
    const at = await dbNow(c);
    const id = await openIncident(c, check, c.envId, at - 8 * DAY_MS, at - 8 * DAY_MS);
    await tenant(c, (q) => q('DELETE FROM checks WHERE org_id = $1 AND id = $2', [c.orgId, check]));
    const held = gate();
    const read = gate();
    const first = tenant(c, async (q) => {
      const step = await closeOrphans(q, c.orgId, orphanInput(at));
      read.open();
      await held.wait;
      return step;
    });
    await read.wait;
    const second = await within(tenant(c, (q) => closeOrphans(q, c.orgId, orphanInput(at))), 5_000);
    held.open();
    expect(await first).toMatchObject({ closed: 1 });
    expect(second).toEqual({ closed: 0, corruptIds: [], read: 0 });
    expect((await incidentState(c, id)).events).toHaveLength(1);
  });

  it('closes the incident of a check that no longer runs in its environment (env_ids), keeps one whose env_ids lists it (T-330)', async () => {
    const c = await createCompany(app, 2);
    const [elsewhere, here] = c.checkIds as [string, string];
    const at = await dbNow(c);
    await tenant(c, async (q) => {
      await q('UPDATE checks SET env_ids = $3::uuid[] WHERE org_id = $1 AND id = $2', [c.orgId, elsewhere, [c.disabledEnvId]]);
      await q('UPDATE checks SET env_ids = $3::uuid[] WHERE org_id = $1 AND id = $2', [c.orgId, here, [c.envId]]);
    });
    const gone = await openIncident(c, elsewhere, c.envId, at - 9 * DAY_MS, at - 8 * DAY_MS);
    const kept = await openIncident(c, here, c.envId, at - 9 * DAY_MS, at - 8 * DAY_MS);
    expect(await tenant(c, (q) => closeOrphans(q, c.orgId, orphanInput(at)))).toEqual({ closed: 1, corruptIds: [], read: 1 });
    expect((await incidentState(c, gone)).status).toBe('resolved');
    expect((await incidentState(c, kept)).status).toBe('triggered');
  });

  it('leaves a resolved incident of a deleted check alone, for the orphans and for the age (T-330)', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0] ?? '';
    const at = await dbNow(c);
    const id = await openIncident(c, check, c.envId, at - 40 * DAY_MS, at - 40 * DAY_MS);
    await tenant(c, async (q) => {
      await q("UPDATE incidents SET status = 'resolved', resolved_at = $3, escalate_at = NULL WHERE org_id = $1 AND id = $2", [c.orgId, id, d(at - 39 * DAY_MS)]);
      await q('DELETE FROM checks WHERE org_id = $1 AND id = $2', [c.orgId, check]);
    });
    const none = { closed: 0, corruptIds: [], read: 0 };
    expect(await tenant(c, (q) => closeOrphans(q, c.orgId, orphanInput(at)))).toEqual(none);
    const age = { at, maxOpenDays: 1, envMaxOpenDays: new Map<string, number | null>(), ackOnResolve: 'leave_null' as const, limit: 100, newId: uuidv7, realtime: silentLogger };
    expect(await tenant(c, (q) => closeOverAge(q, c.orgId, age))).toEqual(none);
    expect(await incidentState(c, id)).toMatchObject({ status: 'resolved', resolvedAt: at - 39 * DAY_MS, events: [] });
  });

  it('reads after the cursor of the walk: an incident at or before it waits for the next walk (T-330)', async () => {
    const c = await createCompany(app, 2);
    const [a, b] = c.checkIds as [string, string];
    const at = await dbNow(c);
    const first = await openIncident(c, a, c.envId, at - 9 * DAY_MS, at - 8 * DAY_MS);
    const second = await openIncident(c, b, c.envId, at - 9 * DAY_MS, at - 8 * DAY_MS);
    expect(first < second).toBe(true);
    await tenant(c, (q) => q('DELETE FROM checks WHERE org_id = $1', [c.orgId]));
    expect(await tenant(c, (q) => closeOrphanPage(q, c.orgId, { ...orphanInput(at), after: first }))).toEqual({ closed: 1, corruptIds: [], read: 1, lastId: second });
    expect([(await incidentState(c, first)).status, (await incidentState(c, second)).status]).toEqual(['triggered', 'resolved']);
    expect(await tenant(c, (q) => closeOrphanPage(q, c.orgId, { ...orphanInput(at), after: second }))).toMatchObject({ read: 0, lastId: null });
  });

  it('the re-enable race (statements.ts ORPHANS_SQL, accepted): a switch-on committed after the read neither waits nor stops the closing (T-330)', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0] ?? '';
    const at = await dbNow(c);
    // the service is switched off in disabledEnvId (createCompany) since long before the 7 days
    const id = await openIncident(c, check, c.disabledEnvId, at - 20 * DAY_MS, at - 20 * DAY_MS);
    const switchOn = (): Promise<unknown> =>
      tenant(c, (q) => q('UPDATE service_envs SET enabled = true WHERE org_id = $1 AND service_id = $2 AND env_id = $3', [c.orgId, c.serviceId, c.disabledEnvId]));
    const step = await tenant(c, (q) =>
      closeOrphans(
        async (sql, values) => {
          const rows = await q(sql, values);
          // between the read and the closing: the switch-on takes no lock the janitor holds, and commits at once
          if (sql === ORPHANS_SQL) await within(switchOn(), 5_000);
          return rows;
        },
        c.orgId,
        orphanInput(at),
      ),
    );
    expect(step).toMatchObject({ closed: 1, read: 1 });
    expect(await incidentState(c, id)).toMatchObject({ status: 'resolved', events: [{ type: 'resolved', actor: null, data: { reason: 'orphaned', mttrMs: 20 * DAY_MS } }] });
    const enabled = await tenant(c, async (q) =>
      (await q('SELECT enabled FROM service_envs WHERE org_id = $1 AND service_id = $2 AND env_id = $3', [c.orgId, c.serviceId, c.disabledEnvId]))[0]?.['enabled'],
    );
    expect(enabled).toBe(true);
    // the check runs there again: a later pass finds nothing to close
    const later = await openIncident(c, check, c.disabledEnvId, at - 20 * DAY_MS, at - 20 * DAY_MS);
    expect(await tenant(c, (q) => closeOrphans(q, c.orgId, orphanInput(at)))).toMatchObject({ closed: 0, read: 0 });
    expect((await incidentState(c, later)).status).toBe('triggered');
  });
});

/** Inserts decided rounds (verdict given) or undecided ones (null) and sets the cursor to the newest. */
async function rounds(c: Company, checkId: string, envId: string, list: readonly (readonly [number, string | null])[]): Promise<void> {
  await tenant(c, async (q) => {
    for (const [at, verdict] of list) {
      await q('INSERT INTO check_rounds (org_id, check_id, env_id, at, deadline_at, expected, verdict) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)', [
        c.orgId,
        checkId,
        envId,
        d(at),
        d(at + MIN),
        '[]',
        verdict,
      ]);
    }
    const newest = Math.max(...list.map(([at]) => at));
    await q(
      `INSERT INTO round_cursors (org_id, check_id, env_id, last_round_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_id, check_id, env_id) DO UPDATE SET last_round_at = excluded.last_round_at`,
      [c.orgId, checkId, envId, d(newest)],
    );
  });
}
const roundTimes = (c: Company, checkId: string, envId: string): Promise<number[]> =>
  tenant(c, async (q) =>
    (await q('SELECT at FROM check_rounds WHERE org_id = $1 AND check_id = $2 AND env_id = $3 ORDER BY at', [c.orgId, checkId, envId])).map((r) =>
      r['at'] instanceof Date ? r['at'].getTime() : Number.NaN,
    ),
  );

describe('check_rounds retention (T-050 review I5)', () => {
  it('deletes decided rounds older than the cutoff that have 60 newer decided ones; keeps the boundary, undecided and the engine window', async () => {
    const c = await createCompany(app, 2);
    const [busy, slow] = c.checkIds as [string, string];
    const cutoff = (await dbNow(c)) - 30 * DAY_MS;
    const recent = Array.from({ length: 60 }, (_, i) => [cutoff + (i + 1) * MIN, 'ok'] as const);
    await rounds(c, busy, c.envId, [
      [cutoff - 3 * MIN, 'blind'],
      [cutoff - 2 * MIN, null],
      [cutoff - 1, 'fail'],
      [cutoff, 'ok'],
      ...recent,
    ]);
    // 61 decided rounds, all older than the cutoff: only the oldest has 60 newer ones
    const old = Array.from({ length: 61 }, (_, i) => [cutoff - (100 - i) * MIN, i % 2 === 0 ? 'ok' : 'fail'] as const);
    await rounds(c, slow, c.envId, old);

    expect(await tenant(c, (q) => pruneRounds(q, c.orgId, d(cutoff), 60, 500))).toBe(3);
    expect(await roundTimes(c, busy, c.envId)).toEqual([cutoff - 2 * MIN, cutoff, ...recent.map(([at]) => at)]);
    expect(await roundTimes(c, slow, c.envId)).toEqual(old.slice(1).map(([at]) => at));
    expect(await tenant(c, (q) => pruneRounds(q, c.orgId, d(cutoff), 60, 500))).toBe(0);
  });

  it('two workers split the rows: the second neither waits for nor deletes what the first holds', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0] ?? '';
    const cutoff = (await dbNow(c)) - 30 * DAY_MS;
    const recent = Array.from({ length: 60 }, (_, i) => [cutoff + (i + 1) * MIN, 'ok'] as const);
    const stale = Array.from({ length: 6 }, (_, i) => [cutoff - (10 - i) * MIN, 'ok'] as const);
    await rounds(c, check, c.envId, [...stale, ...recent]);
    const held = gate();
    const done = gate();
    const first = tenant(c, async (q) => {
      const n = await pruneRounds(q, c.orgId, d(cutoff), 60, 2);
      done.open();
      await held.wait;
      return n;
    });
    await done.wait;
    const second = await within(tenant(c, (q) => pruneRounds(q, c.orgId, d(cutoff), 60, 500)), 5_000);
    held.open();
    expect([await first, second]).toEqual([2, 4]);
    expect(await roundTimes(c, check, c.envId)).toEqual(recent.map(([at]) => at));
  });

  it('keeps a decided round ahead of the round cursor however old, even with 60 newer decided ones (T-330)', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0] ?? '';
    const cutoff = (await dbNow(c)) - 30 * DAY_MS;
    // 70 decided rounds, all older than the cutoff: the oldest 10 have 60 newer ones
    const old = Array.from({ length: 70 }, (_, i) => [cutoff - (100 - i) * MIN, 'ok'] as const);
    await rounds(c, check, c.envId, old);
    const cursorAt = old[5]?.[0] ?? Number.NaN;
    await tenant(c, (q) =>
      q('UPDATE round_cursors SET last_round_at = $4 WHERE org_id = $1 AND check_id = $2 AND env_id = $3', [c.orgId, check, c.envId, d(cursorAt)]),
    );
    // only the six at or behind the cursor go; rounds 7 to 10 are ahead of it
    expect(await tenant(c, (q) => pruneRounds(q, c.orgId, d(cutoff), 60, 500))).toBe(6);
    expect(await roundTimes(c, check, c.envId)).toEqual(old.slice(6).map(([at]) => at));
  });
});

async function addHeartbeat(c: Company): Promise<string> {
  const id = uuidv7();
  const token = randomBytes(24).toString('base64url');
  const enc = encrypt(keyring, { purpose: 'heartbeat-token', orgId: c.orgId, checkId: id }, new Secret(token));
  await tenant(c, (q) =>
    q(
      `INSERT INTO checks (org_id, id, service_id, kind, config, interval_s, run_from, heartbeat_token_hash, heartbeat_token_enc)
       VALUES ($1, $2, $3, 'heartbeat', $4, 30, '{}', $5, $6)`,
      [c.orgId, id, c.serviceId, JSON.stringify({ cron: '0 2 * * *', tz: 'UTC', grace_min: 15 }), createHash('sha256').update(token).digest(), enc],
    ),
  );
  return id;
}
/** One signal; returns its time (the database's), then waits so the next one has a later millisecond. */
async function signal(c: Company, checkId: string, event: 'ping' | 'start' | 'finish' | 'fail'): Promise<number> {
  const at = await tenant(c, async (q) => {
    const row = (await q('INSERT INTO heartbeat_runs (org_id, id, check_id, event) VALUES ($1, $2, $3, $4) RETURNING at', [c.orgId, uuidv7(), checkId, event]))[0];
    return row?.['at'] instanceof Date ? row['at'].getTime() : Number.NaN;
  });
  await sleep(5);
  return at;
}
const runs = (c: Company, checkId: string): Promise<string[]> =>
  tenant(c, async (q) => (await q('SELECT event FROM heartbeat_runs WHERE org_id = $1 AND check_id = $2 ORDER BY at', [c.orgId, checkId])).map((r) => String(r['event'])));
const runTimes = (c: Company, checkId: string): Promise<number[]> =>
  tenant(c, async (q) =>
    (await q('SELECT at FROM heartbeat_runs WHERE org_id = $1 AND check_id = $2 ORDER BY at', [c.orgId, checkId])).map((r) =>
      r['at'] instanceof Date ? r['at'].getTime() : Number.NaN,
    ),
  );

/**
 * What heartbeat/sweep.ts reads of the log of a check (its SNAPSHOT_SQL itself, not a copy, T-192): the newest signal of each event and
 * the first start of the run in progress. The janitor must leave all of them as they were.
 */
interface SweepView {
  readonly lastPing: number | null;
  readonly lastStart: number | null;
  readonly lastFinish: number | null;
  readonly lastFail: number | null;
  readonly firstStart: number | null;
}
const sweepView = (c: Company, checkId: string): Promise<SweepView> =>
  tenant(c, async (q) => {
    const row = (await q(SNAPSHOT_SQL, [c.orgId, checkId]))[0];
    const t = (v: unknown): number | null => (v instanceof Date ? v.getTime() : null);
    return {
      lastPing: t(row?.['last_ping']),
      lastStart: t(row?.['last_start']),
      lastFinish: t(row?.['last_finish']),
      lastFail: t(row?.['last_fail']),
      firstStart: t(row?.['first_start']),
    };
  });

describe('heartbeat_runs retention (found during T-074)', () => {
  it('deletes old signals the sweep no longer reads; keeps the newest of each event, the first start of the open run and the boundary', async () => {
    const c = await createCompany(app, 0);
    const check = await addHeartbeat(c);
    const p1 = await signal(c, check, 'ping');
    await signal(c, check, 'start'); // s1: a newer start and a finish follow
    await signal(c, check, 'finish'); // newest finish
    await signal(c, check, 'ping'); // newest ping
    await signal(c, check, 'start'); // s2: first start of the open run (no ping, finish or fail after it)
    const s3 = await signal(c, check, 'start'); // newest start

    expect(await tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(p1), 500))).toBe(0);
    expect(await tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(p1 + 1), 500))).toBe(1);
    expect(await runs(c, check)).toEqual(['start', 'finish', 'ping', 'start', 'start']);
    expect(await tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(s3 + 1), 500))).toBe(1);
    expect(await runs(c, check)).toEqual(['finish', 'ping', 'start', 'start']);
    expect(await tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(s3 + 1), 500))).toBe(0);
  });

  it('a job that only sends /start: old starts go except the first of the run in progress and the newest; the sweep reads the same (T-330)', async () => {
    const c = await createCompany(app, 0);
    const check = await addHeartbeat(c);
    const starts: number[] = [];
    for (let i = 0; i < 6; i += 1) starts.push(await signal(c, check, 'start'));
    const newest = starts.at(-1) ?? Number.NaN;
    const view = await sweepView(c, check);
    expect(view).toMatchObject({ lastStart: newest, firstStart: starts[0] });

    expect(await tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(newest + 1), 500))).toBe(4);
    expect(await runTimes(c, check)).toEqual([starts[0], newest]);
    expect(await sweepView(c, check)).toEqual(view);
    expect(await tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(newest + 1), 500))).toBe(0);
  });

  it('a run in progress after an end signal keeps its first start and the newest; a later end frees them (T-330)', async () => {
    const c = await createCompany(app, 0);
    const check = await addHeartbeat(c);
    const p = await signal(c, check, 'ping');
    const a = await signal(c, check, 'start'); // first start of the run in progress
    await signal(c, check, 'start'); // b: neither first nor newest
    const s3 = await signal(c, check, 'start');
    const before = await sweepView(c, check);
    expect(before).toMatchObject({ lastPing: p, lastStart: s3, firstStart: a });
    expect(await tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(s3 + 1), 500))).toBe(1);
    expect(await runTimes(c, check)).toEqual([p, a, s3]);
    expect(await sweepView(c, check)).toEqual(before);

    const f = await signal(c, check, 'finish');
    const s4 = await signal(c, check, 'start');
    const after = await sweepView(c, check);
    expect(after).toMatchObject({ lastFinish: f, lastStart: s4, firstStart: s4 });
    expect(await tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(s4 + 1), 500))).toBe(2);
    expect(await runTimes(c, check)).toEqual([p, f, s4]);
    expect(await sweepView(c, check)).toEqual(after);
  });

  it('keeps the newest fail however old, deletes the older ones (T-330)', async () => {
    const c = await createCompany(app, 0);
    const check = await addHeartbeat(c);
    await signal(c, check, 'fail');
    const f2 = await signal(c, check, 'fail');
    const p = await signal(c, check, 'ping');
    expect(await tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(p + 1), 500))).toBe(1);
    expect(await runTimes(c, check)).toEqual([f2, p]);
    expect(await runs(c, check)).toEqual(['fail', 'ping']);
  });

  it('two workers: the second waits for the first (no SKIP LOCKED without an UPDATE right) and deletes nothing twice (T-330)', async () => {
    const c = await createCompany(app, 0);
    const check = await addHeartbeat(c);
    let newest = 0;
    for (let i = 0; i < 4; i += 1) newest = await signal(c, check, 'ping');
    const held = gate();
    const done = gate();
    const first = tenant(c, async (q) => {
      const n = await pruneHeartbeatRuns(q, c.orgId, d(newest + 1), 500);
      done.open();
      await held.wait;
      return n;
    });
    await done.wait;
    let settled = false;
    const second = tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(newest + 1), 500)).finally(() => {
      settled = true;
    });
    await sleep(300);
    expect(settled).toBe(false);
    held.open();
    expect([await first, await second]).toEqual([3, 0]);
    expect(await runTimes(c, check)).toEqual([newest]);
  });

  it('keeps exactly the newest of each event and the open start, whichever end is newest, also in one millisecond (T-192)', async () => {
    const c = await createCompany(app, 0);
    const next = random(1920);
    const pools: readonly (readonly HeartbeatEvent[])[] = [
      ['ping', 'start', 'start', 'finish', 'fail'],
      ['start', 'start', 'start', 'finish'],
      ['start'],
      ['ping', 'finish', 'fail'],
      ['ping', 'start', 'finish', 'fail'],
      ['start', 'start', 'fail'],
    ];
    // the logs by hand: the newest end is a ping, a finish, a fail; an end and a start share a millisecond
    const fixed: readonly (readonly (readonly HeartbeatEvent[])[])[] = [
      [['fail'], ['finish'], ['start'], ['ping'], ['start'], ['start']],
      [['ping'], ['fail'], ['start'], ['finish'], ['start'], ['start']],
      [['ping'], ['finish'], ['start'], ['fail'], ['start'], ['start']],
      [['start'], ['fail', 'start'], ['start', 'start'], ['start']],
    ];
    const logs = [
      ...fixed,
      ...pools.map((pool) => Array.from({ length: 10 }, () => Array.from({ length: 1 + Math.floor(next() * 3) }, () => pool[Math.floor(next() * pool.length)] ?? 'ping'))),
    ];
    const checks: { id: string; since: number; view: SweepView }[] = [];
    for (const bursts of logs) {
      const id = await addHeartbeat(c);
      for (const events of bursts) await burst(c, id, events);
      checks.push({ id, since: await createdAt(c, id), view: await sweepView(c, id) });
    }
    const before = await Promise.all(checks.map((one) => signals(c, one.id)));
    const cutoff = (await dbNow(c)) + 1;
    let deleted = 0;
    for (let pass = 0; pass < 5; pass += 1) {
      const n = await tenant(c, (q) => pruneHeartbeatRuns(q, c.orgId, d(cutoff), 500));
      deleted += n;
      if (n === 0) break;
    }
    const kept = checks.map((one, i) => keptOf(before[i] ?? [], one.since));
    expect(deleted).toBe(before.flat().length - kept.flat().length);
    expect(deleted).toBeGreaterThan(0);
    for (const [i, one] of checks.entries()) {
      expect(await signals(c, one.id), `log ${String(i)}`).toEqual(kept[i]);
      expect(await sweepView(c, one.id), `log ${String(i)}`).toEqual(one.view);
    }
  });
});

const HEARTBEAT_EVENTS = ['ping', 'start', 'finish', 'fail'] as const;
type HeartbeatEvent = (typeof HEARTBEAT_EVENTS)[number];
interface Signal {
  readonly event: HeartbeatEvent;
  readonly at: number;
}
/** Signals in ONE transaction (they share its millisecond: at is now() cut to milliseconds); then a pause for the next millisecond. */
async function burst(c: Company, checkId: string, events: readonly HeartbeatEvent[]): Promise<void> {
  await tenant(c, async (q) => {
    for (const event of events) await q('INSERT INTO heartbeat_runs (org_id, id, check_id, event) VALUES ($1, $2, $3, $4)', [c.orgId, uuidv7(), checkId, event]);
  });
  await sleep(3);
}
const signals = (c: Company, checkId: string): Promise<Signal[]> =>
  tenant(c, async (q) =>
    (await q('SELECT event, at FROM heartbeat_runs WHERE org_id = $1 AND check_id = $2 ORDER BY at, event', [c.orgId, checkId])).map((r) => {
      const event = HEARTBEAT_EVENTS.find((one) => one === r['event']);
      if (event === undefined) throw new Error('unknown event');
      return { event, at: r['at'] instanceof Date ? r['at'].getTime() : Number.NaN };
    }),
  );
const createdAt = (c: Company, checkId: string): Promise<number> =>
  tenant(c, async (q) => {
    const at = (await q('SELECT created_at FROM checks WHERE org_id = $1 AND id = $2', [c.orgId, checkId]))[0]?.['created_at'];
    if (!(at instanceof Date)) throw new Error('no check');
    return at.getTime();
  });
/**
 * What the prune must keep of a log that is older than its cutoff, written out apart from the SQL: every signal at the newest time of its
 * event, and every start at the time of the first start of the run in progress (at or after the newest end plus a millisecond and the
 * creation of the check).
 */
function keptOf(log: readonly Signal[], since: number): Signal[] {
  const newest = (event: HeartbeatEvent): number | null => {
    const times = log.filter((one) => one.event === event).map((one) => one.at);
    return times.length === 0 ? null : Math.max(...times);
  };
  const ends = (['ping', 'finish', 'fail'] as const).flatMap((event) => newest(event) ?? []);
  const bound = Math.max(ends.length === 0 ? Number.NEGATIVE_INFINITY : Math.max(...ends) + 1, since);
  const open = log.filter((one) => one.event === 'start' && one.at >= bound).map((one) => one.at);
  const openStart = open.length === 0 ? null : Math.min(...open);
  return log.filter((one) => one.at === newest(one.event) || (one.event === 'start' && one.at === openStart));
}
/** mulberry32: the same logs on every run. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

async function memberOf(c: Company): Promise<string> {
  const userId = uuidv7();
  await app.tenant(c.orgId, { userId }, async ({ query }) => {
    await query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'Europe/Moscow')", [userId, `${userId}@example.invalid`]);
    await query("INSERT INTO memberships (org_id, user_id, role, scope_kind, env_scope) VALUES ($1, $2, 'engineer', 'all', '{}')", [c.orgId, userId]);
  });
  return userId;
}

describe('ended tokens (Q-62: 90 days)', () => {
  it('deletes ack tokens that expired or were used before the cutoff, keeps those exactly at it', async () => {
    const c = await createCompany(app, 1);
    const userId = await memberOf(c);
    const now = await dbNow(c);
    const incident = await openIncident(c, c.checkIds[0] ?? '', c.envId, now - DAY_MS, now - DAY_MS);
    const cutoff = now - 90 * DAY_MS;
    const tokens: [string, number, number | null][] = [
      ['expired-before', cutoff - 1, null],
      ['expired-at', cutoff, null],
      ['used-before', cutoff + 10 * MIN, cutoff - 1],
      ['used-at', cutoff + 10 * MIN, cutoff],
      ['live', now + 30 * MIN, null],
    ];
    const ids = new Map<string, string>();
    await tenant(c, async (q) => {
      for (const [name, expiresAt, usedAt] of tokens) {
        const id = uuidv7();
        ids.set(id, name);
        await q("INSERT INTO ack_tokens (org_id, id, incident_id, user_id, token_hash, actions, expires_at) VALUES ($1, $2, $3, $4, $5, '{ACK}', $6)", [
          c.orgId,
          id,
          incident,
          userId,
          randomBytes(32),
          d(expiresAt),
        ]);
        if (usedAt !== null) await q('UPDATE ack_tokens SET used_at = $3 WHERE org_id = $1 AND id = $2', [c.orgId, id, d(usedAt)]);
      }
    });
    const audit = await auditCount(c);
    expect(await tenant(c, (q) => pruneAckTokens(q, c.orgId, d(cutoff), 500))).toBe(2);
    const left = await tenant(c, async (q) => (await q('SELECT id FROM ack_tokens WHERE org_id = $1', [c.orgId])).map((r) => ids.get(String(r['id']))));
    expect(left.sort()).toEqual(['expired-at', 'live', 'used-at']);
    expect(await tenant(c, (q) => pruneAckTokens(q, c.orgId, d(cutoff), 500))).toBe(0);
    expect(await auditCount(c)).toBe(audit);
  });

  it('deletes invites that expired or were accepted before the cutoff, keeps those exactly at it', async () => {
    const c = await createCompany(app, 0);
    const now = await dbNow(c);
    const cutoff = now - 90 * DAY_MS;
    const invites: [string, number, number | null][] = [
      ['expired-before', cutoff - 1, null],
      ['expired-at', cutoff, null],
      ['accepted-before', cutoff + DAY_MS, cutoff - 1],
      ['accepted-at', cutoff + DAY_MS, cutoff],
      ['pending', now + DAY_MS, null],
    ];
    const ids = new Map<string, string>();
    await tenant(c, async (q) => {
      for (const [name, expiresAt, acceptedAt] of invites) {
        const id = uuidv7();
        ids.set(id, name);
        await q(
          `INSERT INTO invites (org_id, id, email, role, scope_kind, env_scope, invited_by, token_hash, expires_at, accepted_at)
           VALUES ($1, $2, $3, 'engineer', 'all', '{}', NULL, $4, $5, $6)`,
          [c.orgId, id, `${name}@example.invalid`, randomBytes(32), d(expiresAt), acceptedAt === null ? null : d(acceptedAt)],
        );
      }
    });
    expect(await tenant(c, (q) => pruneInvites(q, c.orgId, d(cutoff), 500))).toBe(2);
    const left = await tenant(c, async (q) => (await q('SELECT id FROM invites WHERE org_id = $1', [c.orgId])).map((r) => ids.get(String(r['id']))));
    expect(left.sort()).toEqual(['accepted-at', 'expired-at', 'pending']);
    expect(await tenant(c, (q) => pruneInvites(q, c.orgId, d(cutoff), 500))).toBe(0);
  });
});

async function addEnv(c: Company, key: string): Promise<string> {
  const id = uuidv7();
  await tenant(c, (q) => q('INSERT INTO environments (org_id, id, name, key, oncall_enabled) VALUES ($1, $2, $3, $4, false)', [c.orgId, id, key, key]));
  return id;
}
const archive = (c: Company, envId: string, at: number | null): Promise<unknown> =>
  tenant(c, (q) => q('UPDATE environments SET archived_at = $3 WHERE org_id = $1 AND id = $2', [c.orgId, envId, at === null ? null : d(at)]));
async function secretFor(c: Company, envIds: readonly (string | null)[]): Promise<void> {
  const secretId = uuidv7();
  await tenant(c, async (q) => {
    await q("INSERT INTO secrets (org_id, id, name, type) VALUES ($1, $2, $3, 'token')", [c.orgId, secretId, `s-${secretId.slice(-8)}`]);
    for (const envId of envIds) {
      const enc = encrypt(keyring, { purpose: 'secret-value', orgId: c.orgId, secretId, environmentId: envId }, new Secret('value'));
      await q('INSERT INTO secret_values (org_id, id, secret_id, env_id, value_enc) VALUES ($1, $2, $3, $4, $5)', [c.orgId, uuidv7(), secretId, envId, enc]);
    }
  });
}
const valuesOf = (c: Company): Promise<(string | null)[]> =>
  tenant(c, async (q) => (await q('SELECT env_id FROM secret_values WHERE org_id = $1', [c.orgId])).map((r) => (typeof r['env_id'] === 'string' ? r['env_id'] : null)));
/** A deploy of the company's service in `envId`, as the deploy API stores it. */
const deployTo = (c: Company, envId: string): Promise<unknown> =>
  tenant(c, (q) =>
    q("INSERT INTO deploys (org_id, id, env_id, service_id, version, deployed_by, source) VALUES ($1, $2, $3, $4, 'v1.2.3', 'ci-bot', 'ci')", [
      c.orgId,
      uuidv7(),
      envId,
      c.serviceId,
    ]),
  );
const deploysOf = (c: Company): Promise<string[]> =>
  tenant(c, async (q) => (await q('SELECT env_id FROM deploys WHERE org_id = $1', [c.orgId])).map((r) => String(r['env_id'])));

describe('archived environments (Q-65: more than 30 days, purged from 31 days)', () => {
  it('deletes the secret values of an environment archived 31 days ago or earlier only; younger, live, default and restored ones stay', async () => {
    const c = await createCompany(app, 0);
    const envs = {
      exactly31: await addEnv(c, 'exactly-31'),
      older: await addEnv(c, 'older'),
      inside31: await addEnv(c, 'inside-31'),
      past30: await addEnv(c, 'past-30'),
      restored: await addEnv(c, 'restored'),
    };
    await secretFor(c, [null, c.envId, ...Object.values(envs)]);
    await secretFor(c, [envs.older]);
    const now = await dbNow(c);
    const cutoff = now - ARCHIVED_ENV_PURGE_AFTER_MS;
    expect(ARCHIVED_ENV_PURGE_AFTER_MS).toBe(31 * DAY_MS);
    await archive(c, envs.exactly31, cutoff);
    await archive(c, envs.older, cutoff - DAY_MS);
    await archive(c, envs.inside31, cutoff + 1);
    // 30 days and a bit: past the restore window of the API, still inside the margin of the purge
    await archive(c, envs.past30, now - 30 * DAY_MS - MIN);
    await archive(c, envs.restored, cutoff - DAY_MS);
    await archive(c, envs.restored, null);
    const audit = await auditCount(c);
    const purge = async (envId: string, limit: number): Promise<number | null> => {
      const counts = await tenant(c, (q) => purgeArchivedEnv(q, c.orgId, envId, d(cutoff), limit, uuidv7));
      if (counts !== null) expect(counts.deploys).toBe(0);
      return counts === null ? null : counts.secretValues;
    };

    expect(await purge(envs.exactly31, 500)).toBe(1);
    expect(await purge(envs.older, 1)).toBe(1);
    expect(await purge(envs.older, 500)).toBe(1);
    expect(await purge(envs.older, 500)).toBe(0);
    expect(await purge(envs.inside31, 500)).toBeNull();
    expect(await purge(envs.past30, 500)).toBeNull();
    expect(await purge(envs.restored, 500)).toBeNull();
    expect(await purge(c.envId, 500)).toBeNull();
    expect((await valuesOf(c)).sort()).toEqual([null, c.envId, envs.inside31, envs.past30, envs.restored].sort());
    const gone = envs.older;
    // the environment row itself stays (see README: its deletion waits for T-177 and the incident cascade)
    expect(await tenant(c, async (q) => (await q('SELECT id FROM environments WHERE org_id = $1 AND id = $2', [c.orgId, gone])).length)).toBe(1);
    // one audit row per step that deleted something (T-329); the empty step and the refused ones write none
    expect(await auditCount(c)).toBe(audit + 3);
    expect(await janitorAudit(c)).toEqual([purgeAudit(envs.exactly31, 1, 0), purgeAudit(envs.older, 1, 0), purgeAudit(envs.older, 1, 0)]);
  });

  it('deletes the deploys of such an environment too, in bounded steps, each with its audit row; younger and live environments keep theirs (T-329)', async () => {
    const c = await createCompany(app, 0);
    const old = await addEnv(c, 'old');
    const young = await addEnv(c, 'young');
    for (const env of [old, old, old, young, c.envId]) await deployTo(c, env);
    await secretFor(c, [old]);
    const now = await dbNow(c);
    const cutoff = now - ARCHIVED_ENV_PURGE_AFTER_MS;
    await archive(c, old, cutoff - 1);
    await archive(c, young, cutoff + 1);
    const audit = await auditCount(c);
    const purge = (envId: string): Promise<unknown> => tenant(c, (q) => purgeArchivedEnv(q, c.orgId, envId, d(cutoff), 2, uuidv7));

    expect(await purge(old)).toEqual({ secretValues: 1, deploys: 2 });
    expect(await purge(old)).toEqual({ secretValues: 0, deploys: 1 });
    expect(await purge(old)).toEqual({ secretValues: 0, deploys: 0 });
    expect(await purge(young)).toBeNull();
    expect((await deploysOf(c)).sort()).toEqual([young, c.envId].sort());
    expect(await valuesOf(c)).toEqual([]);
    expect(await auditCount(c)).toBe(audit + 2);
    expect(await janitorAudit(c)).toEqual([purgeAudit(old, 1, 2), purgeAudit(old, 0, 1)]);
  });

  it('dozor_app deletes a deploy only of an environment archived more than 30 days ago (trigger); a deleted service still takes its deploys', async () => {
    const c = await createCompany(app, 0);
    const past30 = await addEnv(c, 'past-30');
    const inside30 = await addEnv(c, 'inside-30');
    for (const env of [past30, inside30, c.envId]) await deployTo(c, env);
    const now = await dbNow(c);
    await archive(c, past30, now - 30 * DAY_MS - MIN);
    await archive(c, inside30, now - 30 * DAY_MS + MIN);
    const denied = { code: 'permission_denied' };
    const remove = (envId: string): Promise<unknown> => tenant(c, (q) => q('DELETE FROM deploys WHERE org_id = $1 AND env_id = $2', [c.orgId, envId]));
    // trigger deploys_delete_archived_only (42501): a live environment, one archived less than 30 days ago
    await expect(remove(c.envId)).rejects.toMatchObject(denied);
    await expect(remove(inside30)).rejects.toMatchObject(denied);
    expect((await deploysOf(c)).sort()).toEqual([past30, inside30, c.envId].sort());
    await remove(past30);
    expect((await deploysOf(c)).sort()).toEqual([inside30, c.envId].sort());
    // a cascade runs as the owner of the table: the trigger does not stand in the way of deleting a service
    await tenant(c, (q) => q('DELETE FROM services WHERE org_id = $1 AND id = $2', [c.orgId, c.serviceId]));
    expect(await deploysOf(c)).toEqual([]);
    // dozor_system has no right on deploys at all
    await expect(sysQuery((q) => q('DELETE FROM deploys WHERE org_id = $1', [c.orgId]))).rejects.toMatchObject(denied);
  });

  it('a restore in flight is never raced: the purge skips the environment it holds without waiting, and deletes nothing', async () => {
    const c = await createCompany(app, 0);
    const env = await addEnv(c, 'racing');
    await secretFor(c, [env]);
    const cutoff = (await dbNow(c)) - ARCHIVED_ENV_PURGE_AFTER_MS;
    await archive(c, env, cutoff - DAY_MS);
    const held = gate();
    const updated = gate();
    const restore = tenant(c, async (q) => {
      await q('UPDATE environments SET archived_at = NULL WHERE org_id = $1 AND id = $2', [c.orgId, env]);
      updated.open();
      await held.wait;
    });
    await updated.wait;
    expect(await within(tenant(c, (q) => purgeArchivedEnv(q, c.orgId, env, d(cutoff), 500, uuidv7)), 5_000)).toBeNull();
    held.open();
    await restore;
    expect(await valuesOf(c)).toEqual([env]);
  });
});

// ---- idempotency keys (T-358, migration 0004-06) ----
const sysQuery = <T>(fn: (query: Query) => Promise<T>): Promise<T> => system.system(({ query }) => fn(query));
const hash = (): Buffer => randomBytes(32);
const hex = (v: unknown): string => (Buffer.isBuffer(v) ? v.toString('hex') : 'not bytes');
/** A key of the company as the API writes it; `done` with a stored answer. Returns the hex of its key hash. */
async function companyKey(c: Company, actorId: string, expiresAt: number, done = false): Promise<string> {
  const k = hash();
  await tenant(c, (q) =>
    q(
      `INSERT INTO idempotency_keys (org_id, actor_type, actor_id, key_hash, endpoint, request_hash, response_status, response_body,
         completed_at, expires_at)
       VALUES ($1, 'user', $2, $3, 'services.create', $4, $5, $6::jsonb, $7, $8)`,
      [c.orgId, actorId, k, hash(), done ? 201 : null, done ? JSON.stringify({ name: 'a person' }) : null, done ? d(expiresAt - DAY_MS) : null, d(expiresAt)],
    ),
  );
  return k.toString('hex');
}
async function accountKey(userId: string, expiresAt: number): Promise<string> {
  const k = hash();
  await app.user(userId, ({ query }) =>
    query("INSERT INTO account_idempotency_keys (user_id, key_hash, endpoint, request_hash, expires_at) VALUES ($1, $2, 'me.update', $3, $4)", [
      userId,
      k,
      hash(),
      d(expiresAt),
    ]),
  );
  return k.toString('hex');
}
const companyKeys = (c: Company): Promise<string[]> =>
  tenant(c, async (q) => (await q('SELECT key_hash FROM idempotency_keys WHERE org_id = $1', [c.orgId])).map((r) => hex(r['key_hash'])).sort());
const accountKeys = (userId: string): Promise<string[]> =>
  app.user(userId, async ({ query }) =>
    (await query('SELECT key_hash FROM account_idempotency_keys WHERE user_id = $1', [userId])).map((r) => hex(r['key_hash'])).sort(),
  );

describe('expired idempotency keys (T-358)', () => {
  // The cutoffs of these cases lie 400 days back: no key of another test of the slot is that old, and every case deletes what it left
  // (the deletes are across companies), so the counts are exact.
  const made: { companies: Company[]; users: string[] } = { companies: [], users: [] };
  const company = async (): Promise<Company> => {
    const c = await createCompany(app, 0);
    made.companies.push(c);
    return c;
  };
  const person = async (c: Company): Promise<string> => {
    const userId = await memberOf(c);
    made.users.push(userId);
    return userId;
  };
  afterEach(async () => {
    for (const c of made.companies.splice(0)) await tenant(c, (q) => q('DELETE FROM idempotency_keys WHERE org_id = $1', [c.orgId]));
    for (const userId of made.users.splice(0)) {
      await app.user(userId, ({ query }) => query('DELETE FROM account_idempotency_keys WHERE user_id = $1', [userId]));
    }
  });
  it('deletes the keys of every company that expired before the cutoff, done or still in progress; keeps the boundary and younger ones', async () => {
    const c = await company();
    const actor = uuidv7();
    const now = await dbNow(c);
    const cutoff = now - 400 * DAY_MS;
    const before = await companyKey(c, actor, cutoff - 1);
    const beforeDone = await companyKey(c, actor, cutoff - DAY_MS, true);
    const at = await companyKey(c, actor, cutoff);
    const after = await companyKey(c, actor, cutoff + 1, true);
    const live = await companyKey(c, actor, now + DAY_MS);
    expect(await companyKeys(c)).toEqual([before, beforeDone, at, after, live].sort());
    const audit = await auditCount(c);

    expect(await sysQuery((q) => pruneIdempotencyKeys(q, d(cutoff), 500))).toBe(2);
    expect(await companyKeys(c)).toEqual([at, after, live].sort());
    expect(await sysQuery((q) => pruneIdempotencyKeys(q, d(cutoff), 500))).toBe(0);
    expect(await auditCount(c)).toBe(audit);
  });

  it('deletes the keys of every account the same way', async () => {
    const c = await company();
    const userId = await person(c);
    const now = await dbNow(c);
    const cutoff = now - 400 * DAY_MS;
    await accountKey(userId, cutoff - 1);
    const at = await accountKey(userId, cutoff);
    const live = await accountKey(userId, now + DAY_MS);
    expect(await sysQuery((q) => pruneAccountIdempotencyKeys(q, d(cutoff), 500))).toBe(1);
    expect(await accountKeys(userId)).toEqual([at, live].sort());
    expect(await sysQuery((q) => pruneAccountIdempotencyKeys(q, d(cutoff), 500))).toBe(0);
  });

  it('deletes in bounded batches, oldest first', async () => {
    const c = await company();
    const actor = uuidv7();
    const cutoff = (await dbNow(c)) - 400 * DAY_MS;
    const keys: string[] = [];
    for (let i = 5; i >= 1; i -= 1) keys.push(await companyKey(c, actor, cutoff - i * MIN));
    const step = (): Promise<number> => sysQuery((q) => pruneIdempotencyKeys(q, d(cutoff), 2));
    expect(await step()).toBe(2);
    expect(await companyKeys(c)).toEqual(keys.slice(2).sort());
    expect([await step(), await step(), await step()]).toEqual([2, 1, 0]);
    expect(await companyKeys(c)).toEqual([]);
  });

  it('two workers: the second waits for the first and deletes nothing twice', async () => {
    const c = await company();
    const actor = uuidv7();
    const cutoff = (await dbNow(c)) - 400 * DAY_MS;
    for (let i = 1; i <= 3; i += 1) await companyKey(c, actor, cutoff - i * MIN);
    const held = gate();
    const done = gate();
    const first = sysQuery(async (q) => {
      const n = await pruneIdempotencyKeys(q, d(cutoff), 500);
      done.open();
      await held.wait;
      return n;
    });
    await done.wait;
    let settled = false;
    const second = sysQuery((q) => pruneIdempotencyKeys(q, d(cutoff), 500)).finally(() => {
      settled = true;
    });
    await sleep(300);
    // no SKIP LOCKED (dozor_system has no UPDATE right): it waits for the rows the first one deletes
    expect(settled).toBe(false);
    held.open();
    expect([await first, await second]).toEqual([3, 0]);
    expect(await companyKeys(c)).toEqual([]);
  });

  it('a request that takes an expired key again in flight keeps its new key: the janitor waits and does not delete it', async () => {
    const c = await company();
    const actor = uuidv7();
    const now = await dbNow(c);
    const cutoff = now - 400 * DAY_MS;
    const key = await companyKey(c, actor, cutoff - MIN);
    const held = gate();
    const replaced = gate();
    // what IdempotentCall.begin does with an expired row: delete it and insert the key again, in the transaction of the request
    const request = tenant(c, async (q) => {
      await q('DELETE FROM idempotency_keys WHERE org_id = $1 AND actor_type = $2 AND actor_id = $3 AND key_hash = $4', [
        c.orgId,
        'user',
        actor,
        Buffer.from(key, 'hex'),
      ]);
      await q(
        `INSERT INTO idempotency_keys (org_id, actor_type, actor_id, key_hash, endpoint, request_hash, expires_at)
         VALUES ($1, 'user', $2, $3, 'services.create', $4, $5)`,
        [c.orgId, actor, Buffer.from(key, 'hex'), hash(), d(now + DAY_MS)],
      );
      replaced.open();
      await held.wait;
    });
    await replaced.wait;
    let settled = false;
    const janitorStep = sysQuery((q) => pruneIdempotencyKeys(q, d(cutoff), 500)).finally(() => {
      settled = true;
    });
    await sleep(300);
    // the janitor waits for the request that holds the old row (no SKIP LOCKED), it does not delete around it
    expect(settled).toBe(false);
    held.open();
    await request;
    expect(await janitorStep).toBe(0);
    expect(await companyKeys(c)).toEqual([key]);
  });

  it('dozor_system may delete expired keys only and read nothing but the key and its expiry; the API still gives up a live key', async () => {
    const c = await company();
    const userId = await person(c);
    const actor = uuidv7();
    const now = await dbNow(c);
    const live = await companyKey(c, actor, now + DAY_MS, true);
    const liveAccount = await accountKey(userId, now + DAY_MS);
    const denied = { code: 'permission_denied' };
    // trigger <table>_delete_expired_only (42501), whatever the statement
    await expect(sysQuery((q) => q('DELETE FROM idempotency_keys WHERE org_id = $1', [c.orgId]))).rejects.toMatchObject(denied);
    await expect(sysQuery((q) => q('DELETE FROM account_idempotency_keys WHERE user_id = $1', [userId]))).rejects.toMatchObject(denied);
    await expect(sysQuery((q) => pruneIdempotencyKeys(q, d(now + 2 * DAY_MS), 5000))).rejects.toMatchObject(denied);
    // the grants: no answer, no hash of a request, no change
    await expect(sysQuery((q) => q('SELECT response_body FROM idempotency_keys LIMIT 1'))).rejects.toMatchObject(denied);
    await expect(sysQuery((q) => q('SELECT request_hash FROM account_idempotency_keys LIMIT 1'))).rejects.toMatchObject(denied);
    await expect(sysQuery((q) => q('UPDATE idempotency_keys SET expires_at = $2 WHERE org_id = $1', [c.orgId, d(now)]))).rejects.toMatchObject(denied);
    expect(await companyKeys(c)).toEqual([live]);
    expect(await accountKeys(userId)).toEqual([liveAccount]);
    // dozor_app is not limited by the trigger (IdempotentCall.abandon deletes a live key)
    await tenant(c, (q) => q('DELETE FROM idempotency_keys WHERE org_id = $1', [c.orgId]));
    expect(await companyKeys(c)).toEqual([]);
  });
});

// ---- T-329 (migration 0004-19): ended account tokens, the audit log and finished outbox rows, as dozor_system ----
const sysNow = (): Promise<number> =>
  sysQuery(async (q) => {
    const at = (await q(CLOCK_SQL))[0]?.['now_at'];
    if (!(at instanceof Date)) throw new Error('no clock');
    return at.getTime();
  });
const denied = { code: 'permission_denied' };
const tokenTable = (task: AccountTokenTable['task']): AccountTokenTable => {
  const found = ACCOUNT_TOKEN_TABLES.find((t) => t.task === task);
  if (found === undefined) throw new Error(`no token table ${task}`);
  return found;
};
/** The columns that end a row besides its expiry (the `live` condition of the trigger of 0004-19), written out apart from the SQL. */
const END_COLUMNS: Readonly<Record<AccountTokenTable['task'], readonly string[]>> = {
  refresh_tokens: ['used_at', 'revoked_at'],
  sessions: ['revoked_at'],
  password_reset_tokens: ['used_at'],
  pairing_codes: ['used_at'],
  email_codes: ['consumed_at'],
};
/** The column of each table dozor_system must never read. */
const SECRET_COLUMN: Readonly<Record<AccountTokenTable['task'], string>> = {
  refresh_tokens: 'token_hash',
  sessions: 'token_hash',
  password_reset_tokens: 'token_hash',
  pairing_codes: 'token_hash',
  email_codes: 'code_mac',
};

async function newUser(): Promise<string> {
  const userId = uuidv7();
  await app.user(userId, ({ query }) =>
    query("INSERT INTO users (id, email, locale, timezone) VALUES ($1, $2, 'ru', 'Europe/Moscow')", [userId, `${userId}@example.invalid`]),
  );
  return userId;
}

/** One row of `task` of a new account, as the API writes it (one account per row: an account has one open email code per purpose). */
async function tokenRow(task: AccountTokenTable['task'], expiresAt: number, ends: Readonly<Record<string, number>> = {}): Promise<string> {
  const userId = await newUser();
  const id = uuidv7();
  const end = (column: string): Date | null => {
    const at = ends[column];
    return at === undefined ? null : d(at);
  };
  await app.user(userId, async ({ query }) => {
    switch (task) {
      case 'sessions':
        await query('INSERT INTO sessions (id, user_id, token_hash, token_expires_at, expires_at, revoked_at) VALUES ($1, $2, $3, $4, $4, $5)', [
          id,
          userId,
          randomBytes(32),
          d(expiresAt),
          end('revoked_at'),
        ]);
        return;
      case 'refresh_tokens': {
        // its session is live for a year: only the token is under test
        const session = uuidv7();
        await query('INSERT INTO sessions (id, user_id, token_hash, token_expires_at, expires_at) VALUES ($1, $2, $3, $4, $4)', [
          session,
          userId,
          randomBytes(32),
          d(Date.now() + 365 * DAY_MS),
        ]);
        await query(
          'INSERT INTO refresh_tokens (id, user_id, session_id, token_hash, expires_at, used_at, revoked_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [id, userId, session, randomBytes(32), d(expiresAt), end('used_at'), end('revoked_at')],
        );
        return;
      }
      case 'password_reset_tokens':
      case 'pairing_codes':
        await query(`INSERT INTO ${task} (id, user_id, token_hash, expires_at, used_at) VALUES ($1, $2, $3, $4, $5)`, [
          id,
          userId,
          randomBytes(32),
          d(expiresAt),
          end('used_at'),
        ]);
        return;
      case 'email_codes':
        await query("INSERT INTO email_codes (id, user_id, purpose, email, code_mac, expires_at, consumed_at) VALUES ($1, $2, 'login', $3, $4, $5, $6)", [
          id,
          userId,
          `${userId}@example.invalid`,
          `v1.k1.${randomBytes(32).toString('base64url')}`,
          d(expiresAt),
          end('consumed_at'),
        ]);
        return;
    }
  });
  return id;
}

describe('ended account tokens (T-329, Q-62: 90 days after they ended)', () => {
  // The cutoffs lie 400 days back, and every case deletes the ended rows it made (the statements run across accounts), so counts are exact.
  const made: { task: AccountTokenTable['task']; id: string }[] = [];
  afterEach(async () => {
    const rows = made.splice(0);
    const before = d(Date.now() - MIN);
    for (const t of ACCOUNT_TOKEN_TABLES) {
      const ids = rows.filter((r) => r.task === t.task).map((r) => r.id);
      if (ids.length > 0) await sysQuery((q) => q(`DELETE FROM ${t.table} WHERE id = ANY ($1::uuid[]) AND ${t.ended} < $2`, [ids, before]));
    }
  });
  const row = async (task: AccountTokenTable['task'], expiresAt: number, ends: Readonly<Record<string, number>> = {}): Promise<string> => {
    const id = await tokenRow(task, expiresAt, ends);
    made.push({ task, id });
    return id;
  };
  /** The names of the rows of `names` that are still there, read as dozor_system (its grant covers the key). */
  const left = (t: AccountTokenTable, names: ReadonlyMap<string, string>): Promise<string[]> =>
    sysQuery(async (q) => (await q(`SELECT id FROM ${t.table} WHERE id = ANY ($1::uuid[])`, [[...names.keys()]])).map((r) => names.get(String(r['id'])) ?? '?').sort());

  it('keeps them 90 days after they ended', () => {
    expect(ENDED_TOKENS_RETENTION_MS).toBe(90 * DAY_MS);
  });

  for (const t of ACCOUNT_TOKEN_TABLES) {
    it(`${t.task}: deletes rows that expired or ended before the cutoff, oldest first in bounded steps; keeps the boundary and live rows`, async () => {
      const now = await sysNow();
      const cutoff = now - 400 * DAY_MS;
      const names = new Map<string, string>();
      const add = async (name: string, expiresAt: number, ends: Readonly<Record<string, number>> = {}): Promise<void> => {
        names.set(await row(t.task, expiresAt, ends), name);
      };
      await add('expired-before', cutoff - MIN);
      await add('expired-at', cutoff);
      for (const column of END_COLUMNS[t.task]) {
        await add(`${column}-before`, cutoff + DAY_MS, { [column]: cutoff - 1 });
        await add(`${column}-at`, cutoff + DAY_MS, { [column]: cutoff });
      }
      await add('live', now + DAY_MS);
      const step = (limit: number): Promise<number> => sysQuery((q) => pruneAccountTokens(q, t, d(cutoff), limit));
      const kept = ['expired-at', 'live', ...END_COLUMNS[t.task].map((column) => `${column}-at`)].sort();

      expect(await step(1)).toBe(1);
      expect(await left(t, names)).toEqual([...kept, ...END_COLUMNS[t.task].map((column) => `${column}-before`)].sort());
      expect(await step(500)).toBe(END_COLUMNS[t.task].length);
      expect(await left(t, names)).toEqual(kept);
      expect(await step(500)).toBe(0);
    });
  }

  it('a session the janitor deletes takes its refresh tokens with it: the cascade runs as the owner of the table, the trigger lets it', async () => {
    const now = await sysNow();
    const cutoff = now - 400 * DAY_MS;
    const userId = await newUser();
    const [session, refresh] = [uuidv7(), uuidv7()];
    await app.user(userId, async ({ query }) => {
      await query('INSERT INTO sessions (id, user_id, token_hash, token_expires_at, expires_at, revoked_at) VALUES ($1, $2, $3, $4, $4, $5)', [
        session,
        userId,
        randomBytes(32),
        d(cutoff + DAY_MS),
        d(cutoff - 1),
      ]);
      await query('INSERT INTO refresh_tokens (id, user_id, session_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, $5)', [
        refresh,
        userId,
        session,
        randomBytes(32),
        d(now + DAY_MS),
      ]);
    });
    made.push({ task: 'sessions', id: session });
    expect(await sysQuery((q) => pruneAccountTokens(q, tokenTable('sessions'), d(cutoff), 500))).toBe(1);
    expect(await sysQuery((q) => q('SELECT id FROM refresh_tokens WHERE id = $1', [refresh]))).toEqual([]);
  });

  it('dozor_system may delete ended rows only and read nothing but the key and the times; the rows stay as they were', async () => {
    const now = await sysNow();
    for (const t of ACCOUNT_TOKEN_TABLES) {
      const live = await row(t.task, now + DAY_MS);
      // trigger <table>_delete_ended_only (42501), whatever the statement
      await expect(sysQuery((q) => q(`DELETE FROM ${t.table} WHERE id = $1`, [live]))).rejects.toMatchObject(denied);
      await expect(sysQuery((q) => pruneAccountTokens(q, t, d(now + 2 * DAY_MS), 5000))).rejects.toMatchObject(denied);
      // the grants: no secret, no account, no change, no new row
      await expect(sysQuery((q) => q(`SELECT ${SECRET_COLUMN[t.task]} FROM ${t.table} LIMIT 1`))).rejects.toMatchObject(denied);
      await expect(sysQuery((q) => q(`SELECT user_id FROM ${t.table} LIMIT 1`))).rejects.toMatchObject(denied);
      await expect(sysQuery((q) => q(`UPDATE ${t.table} SET expires_at = $2 WHERE id = $1`, [live, d(now)]))).rejects.toMatchObject(denied);
      await expect(sysQuery((q) => q(`INSERT INTO ${t.table} (id, expires_at) VALUES ($1, $2)`, [uuidv7(), d(now)]))).rejects.toMatchObject(denied);
      expect(await sysQuery((q) => q(`SELECT id, expires_at FROM ${t.table} WHERE id = $1`, [live]))).toEqual([{ id: live, expires_at: d(now + DAY_MS) }]);
    }
  });
});

/** Audit entries of company `c` (as the API writes them), then their times set by the owner; returns the ids in the order given. */
async function auditRows(rows: readonly { c: Company; objectType: string; objectId: string; action: string; at: number }[]): Promise<string[]> {
  const ids: string[] = [];
  for (const r of rows) {
    const id = uuidv7();
    ids.push(id);
    await tenant(r.c, (q) =>
      q(
        `INSERT INTO audit_log (org_id, id, actor_type, actor_id, action, object_type, object_id, diff, source)
         VALUES ($1, $2, 'system', NULL, $3, $4, $5, '{}'::jsonb, 'api')`,
        [r.c.orgId, id, r.action, r.objectType, r.objectId],
      ),
    );
  }
  await asOwner(
    'audit_log',
    rows.map((r, i) => ['UPDATE public.audit_log SET at = $3 WHERE org_id = $1 AND id = $2', [r.c.orgId, ids[i], d(r.at)]] as const),
  );
  return ids;
}
const auditLeft = (c: Company, names: ReadonlyMap<string, string>): Promise<string[]> =>
  tenant(c, async (q) => (await q('SELECT id FROM audit_log WHERE org_id = $1 AND id = ANY ($2::uuid[])', [c.orgId, [...names.keys()]])).map((r) => names.get(String(r['id'])) ?? '?').sort());

describe('the audit log (T-329, Q-62: 365 days)', () => {
  it('deletes the entries of the company older than 365 days, oldest first in bounded steps; keeps the boundary and the newest memory of each traffic suggestion', async () => {
    const c = await createCompany(app, 0);
    const other = await createCompany(app, 0);
    const now = await dbNow(c);
    expect(AUDIT_LOG_RETENTION_MS).toBe(365 * DAY_MS);
    const cutoff = now - AUDIT_LOG_RETENTION_MS;
    const [x, y, z, service] = [uuidv7(), uuidv7(), uuidv7(), uuidv7()];
    const traffic = (objectId: string) => ({ objectType: TRAFFIC_DEP_OBJECT, objectId, action: TRAFFIC_DEP_ACTION });
    const plain = { objectType: 'service', objectId: service, action: 'services.update' };
    const rows = [
      // the same object type, another action: no memory, it goes like any entry
      { name: 'x-other-action', c, ...traffic(x), action: 'services.deps.update', at: cutoff - 4 * DAY_MS },
      { name: 'x-1', c, ...traffic(x), at: cutoff - 3 * DAY_MS },
      { name: 'x-2', c, ...traffic(x), at: cutoff - 2 * DAY_MS },
      { name: 'z-older', c, ...traffic(z), at: cutoff - 2 * DAY_MS + MIN },
      { name: 'old-before', c, ...plain, at: cutoff - 1 },
      { name: 'old-at', c, ...plain, at: cutoff },
      { name: 'x-newest', c, ...traffic(x), at: cutoff - DAY_MS },
      { name: 'y-only', c, ...traffic(y), at: cutoff - 5 * DAY_MS },
      { name: 'z-newest', c, ...traffic(z), at: now - DAY_MS },
      { name: 'young', c, ...plain, at: now - DAY_MS },
      // another company: its newer memory of x does not count for this one, and its old entries are not this company's
      { name: 'other-x', c: other, ...traffic(x), at: cutoff - 60 * MIN },
      { name: 'other-old', c: other, ...plain, at: cutoff - 10 * DAY_MS },
    ];
    const ids = await auditRows(rows);
    const names = new Map(ids.map((id, i) => [id, rows[i]?.name ?? '?']));
    const step = (limit: number): Promise<number> => sysQuery((q) => pruneAuditLog(q, c.orgId, d(cutoff), limit));

    expect(await step(2)).toBe(2);
    expect(await auditLeft(c, names)).toEqual(['old-at', 'old-before', 'x-2', 'x-newest', 'y-only', 'young', 'z-newest', 'z-older']);
    expect([await step(2), await step(2), await step(2)]).toEqual([2, 1, 0]);
    expect(await auditLeft(c, names)).toEqual(['old-at', 'x-newest', 'y-only', 'young', 'z-newest']);
    expect(await auditLeft(other, names)).toEqual(['other-old', 'other-x']);
  });

  it('dozor_system may delete an entry only past 365 days and never the newest memory of a suggestion; it reads no actor, diff or environment', async () => {
    const c = await createCompany(app, 0);
    const now = await dbNow(c);
    const cutoff = now - AUDIT_LOG_RETENTION_MS;
    const [young, memory, old] = await auditRows([
      { c, objectType: 'service', objectId: 'a', action: 'services.update', at: now - DAY_MS },
      { c, objectType: TRAFFIC_DEP_OBJECT, objectId: uuidv7(), action: TRAFFIC_DEP_ACTION, at: cutoff - DAY_MS },
      { c, objectType: 'service', objectId: 'a', action: 'services.update', at: cutoff - DAY_MS },
    ]);
    const remove = (id: string | undefined): Promise<unknown> => sysQuery((q) => q('DELETE FROM audit_log WHERE org_id = $1 AND id = $2', [c.orgId, id]));
    // trigger audit_log_delete_expired_only (42501), whatever the statement
    await expect(remove(young)).rejects.toMatchObject(denied);
    await expect(remove(memory)).rejects.toMatchObject(denied);
    await expect(sysQuery((q) => pruneAuditLog(q, c.orgId, d(now + DAY_MS), 5000))).rejects.toMatchObject(denied);
    // the grants: what the WHERE of the janitor needs, nothing else; no change, no new entry
    for (const column of ['actor_type', 'actor_id', 'env_id', 'diff', 'source']) {
      await expect(sysQuery((q) => q(`SELECT ${column} FROM audit_log WHERE org_id = $1 LIMIT 1`, [c.orgId]))).rejects.toMatchObject(denied);
    }
    await expect(sysQuery((q) => q("UPDATE audit_log SET action = 'x.y' WHERE org_id = $1", [c.orgId]))).rejects.toMatchObject(denied);
    await expect(
      sysQuery((q) => q("INSERT INTO audit_log (org_id, id, actor_type, action, object_type, source) VALUES ($1, $2, 'system', 'x.y', 'x', 'system')", [c.orgId, uuidv7()])),
    ).rejects.toMatchObject(denied);
    // the API role deletes no entry at all
    await expect(tenant(c, (q) => q('DELETE FROM audit_log WHERE org_id = $1 AND id = $2', [c.orgId, old]))).rejects.toMatchObject(denied);
    await remove(old);
    const left = await tenant(c, async (q) => (await q('SELECT id FROM audit_log WHERE org_id = $1', [c.orgId])).map((r) => String(r['id'])));
    expect(left.sort()).toEqual([young, memory].sort());
  });
});

/** A notify row of company `c` as the API writes it; its state and age are set with `setOutbox`. Returns its id (bigint as text). */
async function outboxRow(c: Company, payload: Readonly<Record<string, unknown>> = {}): Promise<string> {
  const rows = await tenant(c, (q) => q("INSERT INTO outbox (org_id, kind, payload) VALUES ($1, 'notify', $2::jsonb) RETURNING id", [c.orgId, JSON.stringify(payload)]));
  return String(rows[0]?.['id']);
}
const setOutbox = (rows: readonly (readonly [string, string, number])[]): Promise<void> =>
  asOwner(
    'outbox',
    rows.map(([id, status, at]) => ['UPDATE public.outbox SET status = $2, created_at = $3 WHERE id = $1', [id, status, d(at)]] as const),
  );

describe('finished outbox rows (T-329; how long they are kept is an open parameter)', () => {
  // The cutoffs lie 400 days back; every case removes its rows (as the owner), so counts across companies are exact.
  const made: string[] = [];
  afterEach(async () => {
    const ids = made.splice(0);
    if (ids.length > 0) await asOwner('outbox', [['DELETE FROM public.outbox WHERE id = ANY ($1::bigint[])', [ids]]]);
  });
  const add = async (c: Company, payload?: Readonly<Record<string, unknown>>): Promise<string> => {
    const id = await outboxRow(c, payload);
    made.push(id);
    return id;
  };
  const left = async (c: Company, names: ReadonlyMap<string, string>): Promise<string[]> =>
    (await tenant(c, (q) => q('SELECT id FROM outbox WHERE org_id = $1 AND id = ANY ($2::bigint[])', [c.orgId, [...names.keys()]])))
      .map((r) => names.get(String(r['id'])) ?? '?')
      .sort();

  it('deletes sent, failed and expired rows of every company created before the cutoff; keeps the boundary, pending rows and what a running delivery reads', async () => {
    const c = await createCompany(app, 0);
    const other = await createCompany(app, 0);
    const now = await dbNow(c);
    const cutoff = now - 400 * DAY_MS;
    const parent = await add(c);
    const pendingParent = await add(c);
    const rows: [string, string, string, number][] = [
      // name, id, status, created at
      ['sent-before', await add(c), 'sent', cutoff - 1],
      ['failed-before', await add(c), 'failed', cutoff - 2],
      ['expired-before', await add(c), 'expired', cutoff - 3],
      ['other-company', await add(other), 'sent', cutoff - 4],
      ['sent-at', await add(c), 'sent', cutoff],
      ['pending-old', await add(c), 'pending', cutoff - DAY_MS],
      // the push sender reads the parent of a delivery it sends; the fan-out reads the children of a parent still pending
      ['parent', parent, 'sent', cutoff - DAY_MS],
      ['child-pending', await add(c, { source: 'delivery', parent }), 'pending', cutoff - DAY_MS],
      ['pending-parent', pendingParent, 'pending', cutoff - DAY_MS],
      ['child-of-pending', await add(c, { source: 'delivery', parent: pendingParent }), 'sent', cutoff - DAY_MS],
      // a parent that is no id is no parent, and no failing cast
      ['odd-parent', await add(c, { source: 'delivery', parent: 'not-an-id' }), 'sent', cutoff - 2 * DAY_MS],
      ['huge-parent', await add(c, { source: 'delivery', parent: '9'.repeat(20) }), 'failed', cutoff - 2 * DAY_MS + 1],
    ];
    await setOutbox(rows.map(([, id, status, at]) => [id, status, at] as const));
    const names = new Map(rows.map(([name, id]) => [id, name]));
    const step = (limit: number): Promise<number> => sysQuery((q) => pruneOutbox(q, d(cutoff), limit));

    expect(await step(2)).toBe(2);
    expect(await left(c, names)).not.toContain('odd-parent');
    expect(await left(c, names)).not.toContain('huge-parent');
    expect([await step(2), await step(2), await step(2)]).toEqual([2, 2, 0]);
    expect(await left(c, names)).toEqual(['child-of-pending', 'child-pending', 'parent', 'pending-old', 'pending-parent', 'sent-at']);
    expect(await left(other, names)).toEqual([]);
  });

  it('a row the relay holds is skipped without waiting and deleted by a later run', async () => {
    const c = await createCompany(app, 0);
    const cutoff = (await dbNow(c)) - 400 * DAY_MS;
    const [held, free] = [await add(c), await add(c)];
    await setOutbox([
      [held, 'sent', cutoff - 2],
      [free, 'sent', cutoff - 1],
    ]);
    const release = gate();
    const locked = gate();
    const relay = sysQuery(async (q) => {
      await q('SELECT id FROM outbox WHERE org_id = $1 AND id = $2 FOR UPDATE', [c.orgId, held]);
      locked.open();
      await release.wait;
    });
    await locked.wait;
    expect(await within(sysQuery((q) => pruneOutbox(q, d(cutoff), 500)), 5_000)).toBe(1);
    release.open();
    await relay;
    expect(await sysQuery((q) => pruneOutbox(q, d(cutoff), 500))).toBe(1);
  });

  it('dozor_system may not delete a pending row or a finished one younger than a day (trigger)', async () => {
    const c = await createCompany(app, 0);
    const now = await dbNow(c);
    const [pending, young] = [await add(c), await add(c)];
    await setOutbox([
      [pending, 'pending', now - 400 * DAY_MS],
      [young, 'sent', now - 60 * MIN],
    ]);
    const remove = (id: string): Promise<unknown> => sysQuery((q) => q('DELETE FROM outbox WHERE org_id = $1 AND id = $2', [c.orgId, id]));
    await expect(remove(pending)).rejects.toMatchObject(denied);
    await expect(remove(young)).rejects.toMatchObject(denied);
    await expect(sysQuery((q) => pruneOutbox(q, d(now + DAY_MS), 5000))).rejects.toMatchObject(denied);
    expect(await left(c, new Map([[pending, 'pending'], [young, 'young']]))).toEqual(['pending', 'young']);
  });
});

/**
 * The databases of the janitor limited to the companies of one test (T-330): the lists of dozor_system run as they are (their grants are
 * part of the test), then only the companies `own` and their environments are handed on, and any other company is refused. A tick of a
 * test never touches what other tests left in the slot. The idempotency keys stay across companies (their statements have no company):
 * they only delete keys more than an hour past their expiry.
 */
function ownCompanies(db: JanitorDatabases, own: readonly string[]): JanitorDatabases {
  const mine = new Set(own);
  return {
    system: (fn) =>
      db.system((query) =>
        fn(async (sql, values) => {
          const rows = await query(sql, values);
          if (sql === COMPANIES_SQL) {
            const after = typeof values?.[0] === 'string' ? values[0] : '';
            return [...mine].sort().filter((id) => id > after).slice(0, Number(values?.[1])).map((id) => ({ id }));
          }
          if (sql === ARCHIVED_ENVS_SQL) return rows.filter((row) => mine.has(String(row['org_id'])));
          return rows;
        }),
      ),
    tenant: (orgId, fn) => (mine.has(orgId) ? db.tenant(orgId, fn) : Promise.reject(new Error('a company of another test'))),
  };
}

describe('Janitor.tick with the real roles', () => {
  it('runs every statement of a tick as dozor_system and dozor_app without a failed step, and closes an orphan of this company', async () => {
    const c = await createCompany(app, 1);
    const check = c.checkIds[0] ?? '';
    const at = await dbNow(c);
    const id = await openIncident(c, check, c.envId, at - 8 * DAY_MS, at - 8 * DAY_MS);
    await tenant(c, (q) => q('DELETE FROM checks WHERE org_id = $1 AND id = $2', [c.orgId, check]));
    const env = await addEnv(c, 'old');
    await secretFor(c, [env]);
    await deployTo(c, env);
    await archive(c, env, at - 32 * DAY_MS);
    // keys (T-358): two hours past their expiry go, half an hour past stays (the margin of an hour), a live one stays
    const userId = await memberOf(c);
    const actor = uuidv7();
    await companyKey(c, actor, at - 2 * 60 * MIN, true);
    await accountKey(userId, at - 2 * 60 * MIN);
    const inMargin = await companyKey(c, actor, at - 30 * MIN);
    const live = await companyKey(c, actor, at + DAY_MS);
    const accountInMargin = await accountKey(userId, at - 30 * MIN);
    // T-329: a session revoked 91 days ago goes, one revoked 89 days ago stays; an audit entry 366 days old goes, one of 364 days stays
    const [goneSession, keptSession] = [await tokenRow('sessions', at + DAY_MS, { revoked_at: at - 91 * DAY_MS }), await tokenRow('sessions', at + DAY_MS, { revoked_at: at - 89 * DAY_MS })];
    const [oldEntry, youngEntry] = await auditRows([
      { c, objectType: 'service', objectId: c.serviceId, action: 'services.update', at: at - 366 * DAY_MS },
      { c, objectType: 'service', objectId: c.serviceId, action: 'services.update', at: at - 364 * DAY_MS },
    ]);
    const janitor = new Janitor({
      db: ownCompanies(janitorDatabases(app, system, 30_000), [c.orgId]),
      logger: silentLogger,
      // the outbox retention is open: the longest window the parameter allows, so the statement runs as dozor_system and deletes nothing
      params: { ...ANSWERED_JANITOR_PARAMS, heartbeatRunsRetentionMs: 30 * DAY_MS, outboxRetentionMs: 3650 * DAY_MS },
      companiesPerTick: 100_000,
      environmentsPerTick: 100_000,
    });
    const report = await janitor.tick();
    // this company and its archived environment only (T-330)
    expect(report).toMatchObject({ failed: 0, companies: 1, environments: 1, orphansClosed: 1, secretValues: 1, deploys: 1, auditLog: 1 });
    expect((await incidentState(c, id)).status).toBe('resolved');
    expect(await valuesOf(c)).toEqual([]);
    expect(await deploysOf(c)).toEqual([]);
    expect(report.idempotencyKeys).toBeGreaterThanOrEqual(1);
    expect(report.accountIdempotencyKeys).toBeGreaterThanOrEqual(1);
    expect(await companyKeys(c)).toEqual([inMargin, live].sort());
    expect(await accountKeys(userId)).toEqual([accountInMargin]);
    expect(report.accountTokens).toBeGreaterThanOrEqual(1);
    expect(await sysQuery(async (q) => (await q('SELECT id FROM sessions WHERE id = ANY ($1::uuid[])', [[goneSession, keptSession]])).map((r) => r['id']))).toEqual([keptSession]);
    const entries = await tenant(c, async (q) => (await q('SELECT id FROM audit_log WHERE org_id = $1 AND id = ANY ($2::uuid[])', [c.orgId, [oldEntry, youngEntry]])).map((r) => r['id']));
    expect(entries).toEqual([youngEntry]);
    // the janitor's own audit rows (Q-62 item 5): the closing and the purge step
    expect(await janitorAudit(c)).toEqual([closingAudit(c, id, 'orphaned'), purgeAudit(env, 1, 1)]);
  });

  it('a value another transaction holds during the purge (a secret delete that rolls back) is purged by a later tick, not forgotten (T-330 review)', async () => {
    const c = await createCompany(app, 0);
    const env = await addEnv(c, 'held');
    await secretFor(c, [env]);
    await secretFor(c, [env]);
    await archive(c, env, (await dbNow(c)) - 32 * DAY_MS);
    const janitor = new Janitor({
      db: ownCompanies(janitorDatabases(app, system, 30_000), [c.orgId]),
      logger: silentLogger,
      params: { ...ANSWERED_JANITOR_PARAMS, heartbeatRunsRetentionMs: 30 * DAY_MS },
    });
    // what the API secret delete does: it locks the values of its secret (here one of the two) and may still roll back
    const held = gate();
    const locked = gate();
    const rolledBack = new Error('rolled back on purpose');
    const request = tenant(c, async (q) => {
      const rows = await q('SELECT id FROM secret_values WHERE org_id = $1 AND env_id = $2 ORDER BY id LIMIT 1 FOR UPDATE', [c.orgId, env]);
      expect(rows).toHaveLength(1);
      locked.open();
      await held.wait;
      throw rolledBack;
    });
    await locked.wait;
    // the purge skips the held value without waiting and deletes the other one
    expect(await within(janitor.tick(), 10_000)).toMatchObject({ failed: 0, environments: 1, secretValues: 1 });
    held.open();
    await expect(request).rejects.toBe(rolledBack);
    expect(await valuesOf(c)).toEqual([env]);
    // the environment was not remembered as purged: the next tick visits it again and deletes the value
    expect(await janitor.tick()).toMatchObject({ failed: 0, environments: 1, secretValues: 1 });
    expect(await valuesOf(c)).toEqual([]);
    // now it is empty, and remembered
    expect(await janitor.tick()).toMatchObject({ environments: 0 });
  });
});

describe('lifecycle of the alert rules per environment (T-339)', () => {
  const setRules = async (c: Company, defaults: unknown, overrides: readonly [string, unknown][]) =>
    tenant(c, async (q) => {
      if (defaults !== null) await q('INSERT INTO alert_rules (org_id, defaults) VALUES ($1, $2::jsonb)', [c.orgId, JSON.stringify(defaults)]);
      for (const [env, rules] of overrides) {
        await q('INSERT INTO alert_rule_overrides (org_id, env_id, rules) VALUES ($1, $2, $3::jsonb)', [c.orgId, env, JSON.stringify(rules)]);
      }
    });
  const lifecycle = (c: Company) => tenant(c, (q) => companyLifecycle(q, c.orgId, 7));

  it('companyLifecycle reads the defaults and every environment\'s override in the scope of the company', async () => {
    const c = await createCompany(app, 1);
    const other = await createCompany(app, 1);
    await setRules(c, { orphan_close_days: 3, max_open_days: 30 }, [[c.disabledEnvId, { max_open_days: null, orphan_close_days: 10 }]]);
    const l = await lifecycle(c);
    expect(l.fallback).toEqual({ orphanDays: 3, maxOpenDays: 30 });
    expect(l.byEnv.get(c.envId)).toEqual({ orphanDays: 3, maxOpenDays: 30 });
    expect(l.byEnv.get(c.disabledEnvId)).toEqual({ orphanDays: 10, maxOpenDays: null });
    expect(l.problems).toEqual([]);
    // another company reads its own: nothing stored
    expect((await lifecycle(other)).fallback).toEqual({ orphanDays: 7, maxOpenDays: null });
  });

  it('orphans: the days of the incident\'s environment, exactly at them closed, a millisecond younger kept', async () => {
    const c = await createCompany(app, 2);
    const [a, b] = c.checkIds as [string, string];
    await setRules(c, null, [[c.envId, { orphan_close_days: 2 }]]);
    const at = await dbNow(c);
    const due = await openIncident(c, a, c.envId, at - 5 * DAY_MS, at - 2 * DAY_MS);
    const young = await openIncident(c, b, c.envId, at - 5 * DAY_MS, at - 2 * DAY_MS + 1);
    await tenant(c, (q) => q('DELETE FROM checks WHERE org_id = $1', [c.orgId]));
    const l = await lifecycle(c);
    const envDays = new Map([...l.byEnv].map(([env, x]) => [env, x.orphanDays]));
    expect(await tenant(c, (q) => closeOrphans(q, c.orgId, { ...orphanInput(at), orphanDays: l.fallback.orphanDays, envDays }))).toEqual({ closed: 1, corruptIds: [], read: 1 });
    expect((await incidentState(c, due)).events).toEqual([{ type: 'resolved', actor: null, data: { reason: 'orphaned', mttrMs: 5 * DAY_MS } }]);
    expect((await incidentState(c, young)).status).toBe('triggered');
  });

  it('max_open_days: an incident open exactly that long is closed like an orphan, a younger one and one of an environment without a limit stay', async () => {
    const c = await createCompany(app, 3);
    const [a, b, z] = c.checkIds as [string, string, string];
    await setRules(c, { max_open_days: 30 }, [[c.disabledEnvId, { max_open_days: null }]]);
    const at = await dbNow(c);
    const old = await openIncident(c, a, c.envId, at - 30 * DAY_MS, at - MIN);
    const younger = await openIncident(c, b, c.envId, at - 30 * DAY_MS + 1, at - MIN);
    const unlimited = await openIncident(c, z, c.disabledEnvId, at - 300 * DAY_MS, at - MIN);
    const [audit, outbox] = [await auditCount(c), await outboxCount(c)];
    const l = await lifecycle(c);
    const input = {
      at,
      maxOpenDays: l.fallback.maxOpenDays,
      envMaxOpenDays: new Map([...l.byEnv].map(([env, x]) => [env, x.maxOpenDays])),
      ackOnResolve: 'leave_null' as const,
      limit: 100,
      newId: uuidv7,
      realtime: silentLogger,
    };
    expect(await tenant(c, (q) => closeOverAge(q, c.orgId, input))).toEqual({ closed: 1, corruptIds: [], read: 1 });
    expect(await incidentState(c, old)).toMatchObject({ status: 'resolved', resolvedAt: at, escalateAt: null, events: [{ type: 'resolved', actor: null, data: { reason: 'orphaned', mttrMs: 30 * DAY_MS } }] });
    expect((await incidentState(c, younger)).status).toBe('triggered');
    expect((await incidentState(c, unlimited)).status).toBe('triggered');
    // the incident event keeps the reason the engine knows (orphaned); the audit row names why the janitor closed it (T-329)
    expect([await auditCount(c), await outboxCount(c)]).toEqual([audit + 1, outbox]);
    expect(await janitorAudit(c)).toEqual([closingAudit(c, old, 'max_open')]);
    const announced = async (): Promise<unknown[]> =>
      (await realtimeOf(c)).map((e) => (typeof e === 'object' && e !== null && 'data' in e && typeof e.data === 'object' && e.data !== null && 'incident_id' in e.data ? e.data.incident_id : null));
    expect(await announced()).toEqual([old]);
    // a second run changes nothing; the younger one goes once its 30 days are full
    expect(await tenant(c, (q) => closeOverAge(q, c.orgId, input))).toEqual({ closed: 0, corruptIds: [], read: 0 });
    expect(await tenant(c, (q) => closeOverAge(q, c.orgId, { ...input, at: at + 1 }))).toMatchObject({ closed: 1 });
    expect(await announced()).toEqual([old, younger]);
  });

  it('a tick of the janitor applies both (wired), and an unusable stored document leaves the environment on the interim values', async () => {
    const c = await createCompany(app, 1);
    await setRules(c, { max_open_days: 'never' }, []);
    const at = await dbNow(c);
    const old = await openIncident(c, c.checkIds[0] ?? '', c.envId, at - 3000 * DAY_MS, at - MIN);
    const l = await lifecycle(c);
    expect(l.fallback).toEqual({ orphanDays: 7, maxOpenDays: null });
    expect(l.problems).toEqual([{ part: 'defaults', field: 'max_open_days', envId: null }]);
    await tenant(c, (q) => q('UPDATE alert_rules SET defaults = $2::jsonb WHERE org_id = $1', [c.orgId, JSON.stringify({ max_open_days: 1 })]));
    const janitor = new Janitor({
      db: ownCompanies(janitorDatabases(app, system, 20_000), [c.orgId]),
      logger: silentLogger,
      params: { ...ANSWERED_JANITOR_PARAMS, heartbeatRunsRetentionMs: 30 * DAY_MS },
    });
    // one tick, this company only (T-330)
    expect(await janitor.tick()).toMatchObject({ companies: 1, overAgeClosed: 1, failed: 0 });
    expect((await incidentState(c, old)).status).toBe('resolved');
    // T-378: the wired janitor announces its closing to the panel, once
    expect(await realtimeOf(c)).toEqual([expect.objectContaining({ type: 'incident.resolved', env_id: c.envId, data: expect.objectContaining({ incident_id: old, status: 'resolved' }) as unknown })]);
    await janitor.tick();
    expect(await realtimeOf(c)).toHaveLength(1);
  });
});
