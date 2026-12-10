// Database tests of the ops area (T-023): the results of Q-49 variant a (real privileges of dozor_app on every relation, also on chunks made
// later; the views from one template; leaky conditions; compression, retention and aggregates through the policies of the owner), the claim
// of the scheduler and of the outbox relay by dozor_system, and the constraints of incidents, schedules and lists of ids. The general
// catalog, isolation, model and migration tests cover this area through its area.ts. Data stays small: a few rows per test.
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Grants } from '../../client/area.ts';
import { ACCESS } from '../../client/integration/areas.ts';
import {
  type App,
  appDatabase,
  asContext,
  type Company,
  connect,
  createCompany,
  randomHash,
  stateOf,
  withClient,
} from '../../client/integration/support.ts';
import { uuidv7 } from '../../client/uuid.ts';
import { RESULT_VIEWS } from './access.ts';
import { adminsSnapshot, policySnapshot } from './area.ts';
import { TIMESCALE_PUBLIC_READ } from './timescale-public.ts';

let db: App;
let a: Company;
let b: Company;
let app: pg.Client;
let owner: pg.Client;

beforeAll(async () => {
  db = appDatabase();
  a = await createCompany(db);
  b = await createCompany(db);
  app = await connect('dozor_app');
  owner = await connect('dozor_owner');
});
afterAll(async () => {
  await app.end();
  await owner.end();
  await db.close();
});

const inOrg = <T>(orgId: string, fn: () => Promise<T>): Promise<T> => asContext(app, { 'app.org_id': orgId }, fn);
/** The SQLSTATE of one statement in a transaction of its own that is rolled back. */
const tryIn = (orgId: string, sql: string, values: unknown[] = []): Promise<string | null> => inOrg(orgId, () => stateOf(() => app.query(sql, values)));
/** One statement through the product client, committed. */
const commit = (orgId: string, sql: string, values: unknown[] = []): Promise<unknown> => db.tenant(orgId, ({ query }) => query(sql, values));
const rows = async <T extends object>(client: pg.Client, sql: string, values: unknown[] = []): Promise<T[]> => (await client.query<T>(sql, values)).rows;
/** The plan of a query when a sequential scan is not an option: an index that cannot serve it does not appear. Rolled back. */
async function planOf(client: pg.Client, sql: string): Promise<string> {
  await client.query('BEGIN');
  try {
    await client.query('SET LOCAL enable_seqscan = off');
    return (await rows<{ 'QUERY PLAN': string }>(client, `EXPLAIN ${sql}`)).map((r) => r['QUERY PLAN']).join('\n');
  } finally {
    await client.query('ROLLBACK');
  }
}

// ---- real privileges -------------------------------------------------------------------------------------------------------------

const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];

/**
 * What dozor_app may really do with every relation of every schema (also through PUBLIC), except the catalogs of Postgres: privileges on
 * the whole relation, privileges on at least one column, and privileges of sequences. One line per relation that has any.
 */
async function appPrivileges(client: pg.Client): Promise<string[]> {
  const found = await rows<{ relation: string; whole: string; columns: string; sequence: string }>(
    client,
    `SELECT n.nspname || '.' || c.relname AS relation,
            array_to_string(ARRAY(SELECT p FROM unnest($1::text[]) p WHERE c.relkind <> 'S' AND has_table_privilege('dozor_app', c.oid, p)), ',') AS whole,
            array_to_string(ARRAY(SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) p
                                   WHERE c.relkind <> 'S' AND has_any_column_privilege('dozor_app', c.oid, p)), ',') AS columns,
            array_to_string(ARRAY(SELECT p FROM unnest(ARRAY['USAGE', 'SELECT', 'UPDATE']) p
                                   WHERE c.relkind = 'S' AND has_sequence_privilege('dozor_app', c.oid, p)), ',') AS sequence
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_'`,
    [TABLE_PRIVILEGES],
  );
  return found
    .filter((r) => r.whole !== '' || r.columns !== '' || r.sequence !== '')
    .map((r) => `${r.relation} whole:${r.whole} columns:${r.columns} sequence:${r.sequence}`)
    .sort();
}

/** The same lines from the declared matrix of all areas and the pinned list of Timescale. */
function expectedPrivileges(): string[] {
  const line = (relation: string, grants: Grants): string | null => {
    const whole = ['SELECT', 'INSERT', 'UPDATE'].filter((p, i) => [grants.select, grants.insert, grants.update][i] === 'all');
    if (grants.delete === true) whole.push('DELETE');
    const columns = ['SELECT', 'INSERT', 'UPDATE'].filter((_, i) => [grants.select, grants.insert, grants.update][i] !== undefined);
    if (whole.length === 0 && columns.length === 0) return null;
    return `public.${relation} whole:${whole.join(',')} columns:${columns.join(',')} sequence:`;
  };
  const lines = [...Object.entries(ACCESS.tables), ...Object.entries(ACCESS.views ?? {})].flatMap(([name, rights]) => line(name, rights.app) ?? []);
  for (const [name, privileges] of Object.entries(ACCESS.sequences ?? {})) {
    if (privileges.app.length > 0) lines.push(`public.${name} whole: columns: sequence:${['USAGE', 'SELECT', 'UPDATE'].filter((p) => privileges.app.includes(p as never)).join(',')}`);
  }
  for (const relation of TIMESCALE_PUBLIC_READ) {
    lines.push(relation.endsWith('_seq') || relation.endsWith('constraint_name') ? `${relation} whole: columns: sequence:SELECT` : `${relation} whole:SELECT columns:SELECT sequence:`);
  }
  return lines.sort();
}

describe('real privileges of dozor_app (Q-49 a)', () => {
  it('on every relation of every schema are exactly the declared ones and the pinned catalog of Timescale', async () => {
    expect(await appPrivileges(owner)).toEqual(expectedPrivileges());
  });

  it('chunks, compressed chunks and the internal tables made later give it nothing either', async () => {
    await owner.query('BEGIN');
    try {
      const before = (await rows<{ n: number }>(owner, `SELECT count(*)::int AS n FROM show_chunks('public.check_results')`))[0]?.n ?? 0;
      // Two rows far from all others: chunks of their own, one of them compressed at once.
      await owner.query(
        `INSERT INTO public.check_results (time, org_id, check_id, env_id, location, outcome) VALUES
           ('2001-01-01Z', $1, $2, $3, 'fra', 'ok'), ('2001-03-01Z', $1, $2, $3, 'fra', 'fail')`,
        [a.orgId, a.checkId, a.envId],
      );
      const made = await rows<{ chunk: string }>(owner, `SELECT show_chunks('public.check_results', older_than => '2002-01-01Z'::timestamptz)::text AS chunk`);
      expect(made).toHaveLength(2);
      await owner.query('SELECT compress_chunk($1::regclass)', [made[0]?.chunk]);
      const after = (await rows<{ n: number }>(owner, `SELECT count(*)::int AS n FROM show_chunks('public.check_results')`))[0]?.n ?? 0;
      expect(after).toBe(before + 2);
      const compressed = await rows<{ n: number }>(
        owner,
        `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = '_timescaledb_internal' AND c.relname LIKE 'compress_hyper_%_chunk'`,
      );
      expect(compressed[0]?.n).toBeGreaterThan(0);
      expect(await appPrivileges(owner)).toEqual(expectedPrivileges());
    } finally {
      await owner.query('ROLLBACK');
    }
  });

  it.each([
    ['a chunk', `SELECT format('GRANT SELECT ON %s TO dozor_app', c) FROM show_chunks('public.check_results') c LIMIT 1`],
    ['the hypertable', `SELECT 'GRANT SELECT ON public.check_results TO dozor_app'`],
    ['an aggregate', `SELECT 'GRANT SELECT ON public.check_results_1h TO dozor_app'`],
    [
      'a materialization table',
      `SELECT format('GRANT SELECT ON _timescaledb_internal.%I TO dozor_app', h.table_name) FROM _timescaledb_catalog.continuous_agg a
         JOIN _timescaledb_catalog.hypertable h ON h.id = a.mat_hypertable_id WHERE a.user_view_name = 'uptime_daily'`,
    ],
    ['a column of a chunk', `SELECT format('GRANT SELECT (org_id) ON %s TO dozor_app', c) FROM show_chunks('public.check_results') c LIMIT 1`],
    ['a grant to PUBLIC', `SELECT format('GRANT SELECT ON %s TO PUBLIC', c) FROM show_chunks('public.check_results') c LIMIT 1`],
  ])('is red when the app gets access to %s', async (_name, makeGrant) => {
    await owner.query('BEGIN');
    try {
      const grant = (await rows<Record<string, string>>(owner, makeGrant))[0];
      expect(grant).toBeDefined();
      await owner.query(Object.values(grant ?? {})[0] ?? '');
      expect(await appPrivileges(owner)).not.toEqual(expectedPrivileges());
    } finally {
      await owner.query('ROLLBACK');
    }
  });
});

// ---- the views -------------------------------------------------------------------------------------------------------------------

const TEMPLATE = (source: string): RegExp =>
  new RegExp(
    `^SELECT [\\s\\S]+ FROM ${source}\\s+WHERE \\(org_id = \\( SELECT \\(NULLIF\\(current_setting\\('app\\.org_id'::text, true\\), ''::text\\)\\)::uuid AS "nullif"\\)\\);$`,
  );

describe('the views over the results', () => {
  it('are made by one template, with security_barrier, owned by dozor_owner, and read nothing but their source', async () => {
    const views = await rows<{ name: string; options: string[] | null; owner: string; bypass: boolean; definition: string }>(
      owner,
      `SELECT c.relname AS name, c.reloptions AS options, r.rolname AS owner, r.rolbypassrls AS bypass, pg_get_viewdef(c.oid) AS definition
         FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY ($1)`,
      [Object.keys(RESULT_VIEWS)],
    );
    expect(views.map((v) => v.name).sort()).toEqual(Object.keys(RESULT_VIEWS).sort());
    for (const view of views) {
      const source = RESULT_VIEWS[view.name as keyof typeof RESULT_VIEWS];
      expect(view.options, view.name).toContain('security_barrier=true');
      expect(view.owner).toBe('dozor_owner');
      expect(view.bypass).toBe(false);
      expect(view.definition.trim(), view.name).toMatch(TEMPLATE(source));
      // Only the source: never a table with FORCE row level security, which the owner would read as empty.
      const read = await rows<{ relation: string }>(
        owner,
        `SELECT DISTINCT d.refobjid::regclass::text AS relation FROM pg_depend d JOIN pg_rewrite w ON w.oid = d.objid
          WHERE w.ev_class = $1::regclass AND d.refobjid <> $1::regclass AND d.classid = 'pg_rewrite'::regclass AND d.refclassid = 'pg_class'::regclass`,
        [`public.${view.name}`],
      );
      expect(read.map((r) => r.relation)).toEqual([source]);
    }
  });

  it.each(Object.keys(RESULT_VIEWS))('%s shows nothing without a company and only the own rows with one', async (view) => {
    const seen = async (): Promise<string[]> => (await rows<{ o: string }>(app, `SELECT DISTINCT org_id::text AS o FROM public.${view}`)).map((r) => r.o);
    await asContext(app, {}, async () => expect(await seen()).toEqual([]));
    await asContext(app, { 'app.org_id': '' }, async () => expect(await seen()).toEqual([]));
    await asContext(app, { 'app.user_id': a.owner.userId }, async () => expect(await seen()).toEqual([]));
    await inOrg(a.orgId, async () => expect(await seen()).toEqual([a.orgId]));
    await inOrg(b.orgId, async () => expect(await seen()).toEqual([b.orgId]));
  });

  it.each(Object.keys(RESULT_VIEWS))('%s: a leaky condition never sees a row of another company', async (view) => {
    const leaky = (target: string): string[] => [
      `1 / (CASE WHEN org_id = '${target}' THEN 0 ELSE 1 END) = 1`,
      `(CASE WHEN org_id = '${target}' THEN 'x' ELSE '1' END)::int = 1`,
      `(CASE WHEN org_id = '${target}' THEN org_id::text::int ELSE 1 END) = 1`,
    ];
    await inOrg(a.orgId, async () => {
      for (const condition of leaky(b.orgId)) {
        expect(await stateOf(() => app.query(`SELECT count(*) FROM public.${view} WHERE ${condition}`)), condition).toBeNull();
      }
      // The same conditions do run on the own rows: the test would see a leak.
      for (const condition of leaky(a.orgId)) {
        expect(await stateOf(() => app.query(`SELECT count(*) FROM public.${view} WHERE ${condition}`)), condition).not.toBeNull();
      }
    });
  });

  it('the app writes results of its company through the view, never those of another one, and changes nothing', async () => {
    const sql = `INSERT INTO public.check_results_of_org (time, org_id, check_id, env_id, location, outcome) VALUES (now(), $1, $2, $3, 'hel', 'fail')`;
    expect(await tryIn(a.orgId, sql, [a.orgId, a.checkId, a.envId])).toBeNull();
    expect(await tryIn(a.orgId, sql, [b.orgId, a.checkId, a.envId])).toBe('44000');
    expect(await tryIn(a.orgId, 'UPDATE public.check_results_of_org SET outcome = outcome')).toBe('42501');
    expect(await tryIn(a.orgId, 'DELETE FROM public.check_results_of_org')).toBe('42501');
    await asContext(app, {}, async () => expect(await stateOf(() => app.query(sql, [a.orgId, a.checkId, a.envId]))).toBe('44000'));
  });
});

// ---- compression, retention and aggregates ---------------------------------------------------------------------------------------

describe('the policies of the owner', () => {
  const jobsOf = async (hypertable: string): Promise<{ id: number; proc: string }[]> =>
    rows<{ id: number; proc: string }>(owner, `SELECT job_id AS id, proc_name AS proc FROM timescaledb_information.jobs WHERE hypertable_name = $1 ORDER BY 1`, [
      hypertable,
    ]);
  const materialization = async (view: string): Promise<string> =>
    (
      await rows<{ name: string }>(
        owner,
        `SELECT materialization_hypertable_name AS name FROM timescaledb_information.continuous_aggregates WHERE view_name = $1`,
        [view],
      )
    )[0]?.name ?? '';

  it('are jobs of dozor_owner: compression and retention of the results, refresh and retention of each aggregate', async () => {
    const jobs = await rows<{ proc: string; owner: string; hypertable: string }>(
      owner,
      `SELECT proc_name AS proc, owner::text AS owner, hypertable_name AS hypertable FROM timescaledb_information.jobs WHERE job_id >= 1000`,
    );
    expect(jobs.every((j) => j.owner === 'dozor_owner')).toBe(true);
    expect(jobs.filter((j) => j.hypertable === 'check_results').map((j) => j.proc).sort()).toEqual(['policy_compression', 'policy_retention']);
    for (const view of ['check_results_1m', 'check_results_1h', 'uptime_daily']) {
      expect((await jobsOf(await materialization(view))).map((j) => j.proc).sort()).toEqual(['policy_refresh_continuous_aggregate', 'policy_retention']);
    }
  });

  it('compress old chunks, drop expired ones and materialise the aggregates, the views still show the rows of the company', async () => {
    // Four rows of company A: 2 hours, 10 days and 40 days ago, as the writer of results would make them.
    await withClient('dozor_owner', (client) =>
      client.query(
        `INSERT INTO public.check_results (time, org_id, check_id, env_id, location, outcome, latency_ms) VALUES
           (date_trunc('milliseconds', now()) - interval '2 hours', $1, $2, $3, 'fra', 'ok', 150),
           (date_trunc('milliseconds', now()) - interval '2 hours', $1, $2, $3, 'hel', 'fail', 9000),
           (date_trunc('milliseconds', now()) - interval '10 days', $1, $2, $3, 'fra', 'ok', 100),
           (date_trunc('milliseconds', now()) - interval '40 days', $1, $2, $3, 'fra', 'ok', 100)`,
        [a.orgId, a.checkId, a.envId],
      ),
    );
    for (const job of await jobsOf('check_results')) await owner.query(`CALL run_job(${job.id})`);
    for (const view of ['check_results_1m', 'check_results_1h', 'uptime_daily']) {
      for (const job of await jobsOf(await materialization(view))) if (job.proc === 'policy_refresh_continuous_aggregate') await owner.query(`CALL run_job(${job.id})`);
    }

    const chunks = await rows<{ compressed: boolean; end: Date }>(
      owner,
      `SELECT is_compressed AS compressed, range_end AS end FROM timescaledb_information.chunks WHERE hypertable_name = 'check_results'`,
    );
    expect(chunks.some((c) => c.compressed)).toBe(true);
    expect(chunks.every((c) => c.end.getTime() > Date.now() - 31 * 86_400_000)).toBe(true);
    const old = await rows<{ n: number }>(owner, `SELECT count(*)::int AS n FROM public.check_results WHERE time < now() - interval '35 days'`);
    expect(old[0]?.n).toBe(0);
    const hour = await materialization('check_results_1h');
    const materialised = await rows<{ n: number }>(owner, `SELECT count(*)::int AS n FROM _timescaledb_internal.${hour} WHERE org_id = $1`, [a.orgId]);
    expect(materialised[0]?.n).toBeGreaterThan(0);

    await inOrg(a.orgId, async () => {
      const raw = await rows<{ n: number }>(app, `SELECT count(*)::int AS n FROM public.check_results_of_org WHERE time < now() - interval '9 days'`);
      expect(raw[0]?.n).toBe(1);
      const hours = await rows<{ total: string; failed: string; histogram: number[] | null }>(
        app,
        `SELECT total::text, failed::text, latency_histogram AS histogram FROM public.check_results_1h_of_org
          WHERE check_id = $1 AND bucket = time_bucket('1 hour', now() - interval '2 hours')`,
        [a.checkId],
      );
      expect(hours.map((h) => [h.total, h.failed])).toEqual([['2', '1']]);
      expect(hours[0]?.histogram).toHaveLength(102);
    });
    await inOrg(b.orgId, async () => {
      const seen = await rows<{ n: number }>(app, `SELECT count(*)::int AS n FROM public.check_results_1h_of_org WHERE org_id = $1`, [a.orgId]);
      expect(seen[0]?.n).toBe(0);
    });
  });

  it('T-323 (0003-98): the latency histograms of hours and days hold the results with a latency only, in real time and materialised', async () => {
    // One hour: an answer at 5000 ms, 19 timeouts and a no_data row (latency NULL). histogram() of 0002-01 counted every NULL in the bucket
    // of the latency evaluated before it: 21 in the histogram for 1 answer.
    const write = (at: string) =>
      withClient('dozor_owner', (client) =>
        client.query(
          `INSERT INTO public.check_results (time, org_id, check_id, env_id, location, outcome, latency_ms)
           SELECT ${at} + make_interval(secs => n), $1, $2, $3, 'fra', CASE WHEN n = 0 THEN 'ok' WHEN n = 20 THEN 'no_data' ELSE 'fail' END,
                  CASE WHEN n = 0 THEN 5000 END
             FROM generate_series(0, 20) n`,
          [a.orgId, a.checkId, a.envId],
        ),
      );
    type Bucket = { total: string; count: string; histogram: number[] | null };
    const read = (view: string, width: string, at: string) =>
      inOrg(a.orgId, () =>
        rows<Bucket>(
          app,
          `SELECT total::text, latency_count::text AS count, latency_histogram AS histogram FROM public.${view}
            WHERE check_id = $1 AND bucket = time_bucket('${width}', ${at})`,
          [a.checkId],
        ),
      );
    const expectAnswerOnly = (found: Bucket[], name: string) => {
      expect(found.map((h) => [h.total, h.count]), name).toEqual([['21', '1']]);
      const histogram = found[0]?.histogram ?? [];
      expect(histogram, name).toHaveLength(102);
      expect(histogram.reduce((n, c) => n + Number(c), 0), name).toBe(1);
      expect(Number(histogram[51]), name).toBe(1); // [5000, 5100) ms
    };
    // Two hours ahead is never materialised (end_offset 1 hour): real time. Not the current hour, which holds the row of the area.
    const ahead = `date_trunc('hour', now()) + interval '2 hours'`;
    await write(ahead);
    expectAnswerOnly(await read('check_results_1h_of_org', '1 hour', ahead), 'real time, hour');
    // Five hours ago, materialised by the refresh policies.
    const earlier = `date_trunc('hour', now()) - interval '5 hours'`;
    await write(earlier);
    for (const view of ['check_results_1h', 'uptime_daily']) {
      for (const job of await jobsOf(await materialization(view))) if (job.proc === 'policy_refresh_continuous_aggregate') await owner.query(`CALL run_job(${job.id})`);
    }
    const hour = await materialization('check_results_1h');
    const stored = await rows<{ n: number }>(owner, `SELECT count(*)::int AS n FROM _timescaledb_internal.${hour} WHERE org_id = $1 AND bucket = ${earlier}`, [a.orgId]);
    expect(stored[0]?.n).toBe(1);
    expectAnswerOnly(await read('check_results_1h_of_org', '1 hour', earlier), 'materialised, hour');
    // The day holds both hours (and the rows of the test before): every histogram cell is an answer.
    const days = await inOrg(a.orgId, () =>
      rows<Bucket>(app, `SELECT total::text, latency_count::text AS count, latency_histogram AS histogram FROM public.uptime_daily_of_org WHERE check_id = $1`, [a.checkId]),
    );
    expect(days.length).toBeGreaterThan(0);
    for (const day of days) expect((day.histogram ?? []).reduce((n, c) => n + Number(c), 0)).toBe(Number(day.count));
  });
});

// ---- dozor_system: scheduler and outbox relay ------------------------------------------------------------------------------------

describe('the scheduler and the outbox relay (dozor_system)', () => {
  it('claim due checks with FOR UPDATE SKIP LOCKED and move only due_at', async () => {
    const first = await connect('dozor_system');
    const second = await connect('dozor_system');
    try {
      await first.query('BEGIN');
      const claimed = await rows<{ check_id: string }>(
        first,
        `SELECT check_id FROM public.check_due WHERE org_id = ANY ($1) ORDER BY due_at, check_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [[a.orgId, b.orgId]],
      );
      expect(claimed).toHaveLength(1);
      await second.query('BEGIN');
      const others = await rows<{ check_id: string }>(
        second,
        `SELECT check_id FROM public.check_due WHERE org_id = ANY ($1) ORDER BY due_at, check_id FOR UPDATE SKIP LOCKED`,
        [[a.orgId, b.orgId]],
      );
      expect(others.map((r) => r.check_id)).not.toContain(claimed[0]?.check_id);
      expect(others.length).toBeGreaterThan(0);
      await second.query('ROLLBACK');
      expect((await first.query(`UPDATE public.check_due SET due_at = due_at + interval '30 seconds' WHERE check_id = $1`, [claimed[0]?.check_id])).rowCount).toBe(1);
      expect(await stateOf(() => first.query(`UPDATE public.check_due SET check_id = check_id`))).toBe('42501');
      await first.query('ROLLBACK');
      expect(await stateOf(() => first.query('DELETE FROM public.check_due'))).toBe('42501');
      // A check without a due time is scheduled by the scheduler itself.
      await first.query('BEGIN');
      const missing = await rows<{ n: number }>(
        first,
        `INSERT INTO public.check_due (org_id, check_id, due_at)
           SELECT c.org_id, c.id, now() FROM public.checks c WHERE c.org_id = ANY ($1)
              AND NOT EXISTS (SELECT 1 FROM public.check_due d WHERE d.org_id = c.org_id AND d.check_id = c.id) RETURNING 1 AS n`,
        [[a.orgId, b.orgId]],
      );
      // The fixture schedules one check per company; the heartbeat of each has no due time yet.
      expect(missing).toHaveLength(2);
      await first.query('ROLLBACK');
    } finally {
      await first.end();
      await second.end();
    }
  });

  it('the incident sweep reads due escalations of all companies, and nothing else of an incident', async () => {
    await withClient('dozor_system', async (system) => {
      const due = await rows<{ org_id: string }>(
        system,
        `SELECT org_id FROM public.incidents WHERE escalate_at IS NOT NULL AND status <> 'resolved' AND org_id = ANY ($1)`,
        [[a.orgId, b.orgId]],
      );
      expect(due.map((r) => r.org_id).sort()).toEqual([a.orgId, b.orgId].sort());
      expect(await stateOf(() => system.query('SELECT title FROM public.incidents LIMIT 1'))).toBe('42501');
      expect(await planOf(system, `SELECT id FROM public.incidents WHERE escalate_at < now() AND status <> 'resolved'`)).toMatch(/incidents_escalate_at_idx/);
    });
    const indexes = await rows<{ def: string }>(owner, `SELECT pg_get_indexdef('public.incidents_escalate_at_idx'::regclass) AS def`);
    expect(indexes[0]?.def).toMatch(/\(escalate_at\) WHERE \(\(escalate_at IS NOT NULL\) AND \(status <> 'resolved'::text\)\)/);
  });

  it('the deadline sweep reads the undecided rounds of all companies by their deadline, never what was expected, and writes nothing', async () => {
    const at = new Date(Date.now() - 120_000);
    const deadline = new Date(Date.now() - 60_000);
    for (const c of [a, b]) {
      await commit(c.orgId, `INSERT INTO check_rounds (org_id, check_id, env_id, at, deadline_at, expected) VALUES ($1, $2, $3, $4, $5, '[]')`, [
        c.orgId,
        c.checkId,
        c.envId,
        at,
        deadline,
      ]);
    }
    await withClient('dozor_system', async (system) => {
      const late = await rows<{ org_id: string }>(
        system,
        `SELECT org_id FROM public.check_rounds WHERE verdict IS NULL AND deadline_at < now() AND at = $1 AND org_id = ANY ($2)`,
        [at, [a.orgId, b.orgId]],
      );
      expect(late.map((r) => r.org_id).sort()).toEqual([a.orgId, b.orgId].sort());
      expect(await planOf(system, 'SELECT org_id, check_id, env_id, at FROM public.check_rounds WHERE verdict IS NULL AND deadline_at < now()')).toMatch(
        /check_rounds_deadline_idx/,
      );
      expect(await stateOf(() => system.query('SELECT expected FROM public.check_rounds LIMIT 1'))).toBe('42501');
      expect(await stateOf(() => system.query(`UPDATE public.check_rounds SET verdict = 'blind'`))).toBe('42501');
    });
    const indexes = await rows<{ def: string }>(owner, `SELECT pg_get_indexdef('public.check_rounds_deadline_idx'::regclass) AS def`);
    expect(indexes[0]?.def).toMatch(/\(deadline_at\) WHERE \(verdict IS NULL\)$/);
  });

  it('the verdict of a round is written once (check_rounds_verdict_once)', async () => {
    const at = new Date(Date.now() - 300_000);
    await commit(a.orgId, `INSERT INTO check_rounds (org_id, check_id, env_id, at, deadline_at, expected) VALUES ($1, $2, $3, $4, $4, '[]')`, [
      a.orgId,
      a.checkId,
      a.otherEnvId,
      at,
    ]);
    const verdict = (value: string | null): Promise<string | null> =>
      tryIn(a.orgId, 'UPDATE public.check_rounds SET verdict = $1 WHERE env_id = $2 AND at = $3', [value, a.otherEnvId, at]);
    expect(await verdict('fail')).toBeNull();
    await commit(a.orgId, `UPDATE check_rounds SET verdict = 'fail' WHERE env_id = $1 AND at = $2`, [a.otherEnvId, at]);
    expect(await verdict('fail')).toBeNull();
    expect(await verdict('ok')).toBe('23514');
    expect(await verdict(null)).toBe('23514');
    expect(await tryIn(a.orgId, `UPDATE public.check_rounds SET deadline_at = deadline_at WHERE env_id = $1`, [a.otherEnvId])).toBe('42501');
  });

  it('a round is not invalid by default; the app marks it with the verdict (T-220), the system role cannot read the mark', async () => {
    const at = new Date(Date.now() - 600_000);
    await commit(a.orgId, `INSERT INTO check_rounds (org_id, check_id, env_id, at, deadline_at, expected) VALUES ($1, $2, $3, $4, $4, '[]')`, [
      a.orgId,
      a.checkId,
      a.otherEnvId,
      at,
    ]);
    const mark = () => inOrg(a.orgId, () => rows<{ invalid: boolean }>(app, 'SELECT invalid FROM public.check_rounds WHERE env_id = $1 AND at = $2', [a.otherEnvId, at]));
    expect((await mark())[0]?.invalid).toBe(false);
    await commit(a.orgId, `UPDATE check_rounds SET verdict = 'blind', invalid = true WHERE env_id = $1 AND at = $2`, [a.otherEnvId, at]);
    expect((await mark())[0]?.invalid).toBe(true);
    await withClient('dozor_system', async (system) => {
      expect(await stateOf(() => system.query('SELECT invalid FROM public.check_rounds LIMIT 1'))).toBe('42501');
    });
  });

  it('a new outbox row has no next_retry_at and the app cannot write the delivery state; the relay moves it', async () => {
    await inOrg(a.orgId, async () => {
      const made = await rows<{ id: string; status: string; attempts: number; max_attempts: number; next_retry_at: Date | null; last_attempt_at: Date | null; retry_delay_ms: string | null }>(
        app,
        `INSERT INTO public.outbox (org_id, kind, payload) VALUES ($1, 'webhook', '{"x": 1}') RETURNING *`,
        [a.orgId],
      );
      expect(made[0]).toMatchObject({ status: 'pending', attempts: 0, max_attempts: 5, next_retry_at: null, last_attempt_at: null, retry_delay_ms: null });
    });
    for (const sql of [
      `INSERT INTO public.outbox (org_id, kind, payload, next_retry_at) VALUES ($1, 'notify', '{}', now())`,
      `INSERT INTO public.outbox (org_id, kind, payload, status) VALUES ($1, 'notify', '{}', 'sent')`,
    ]) {
      expect(await tryIn(a.orgId, sql, [a.orgId]), sql).toBe('42501');
    }
    expect(await tryIn(a.orgId, `UPDATE public.outbox SET status = 'sent'`)).toBe('42501');
    await withClient('dozor_system', async (relay) => {
      await relay.query('BEGIN');
      const claimed = await rows<{ id: string }>(
        relay,
        `SELECT id FROM public.outbox WHERE status = 'pending' AND org_id = $1 ORDER BY coalesce(next_retry_at, due_at, created_at) LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [a.orgId],
      );
      expect(claimed).toHaveLength(1);
      const sql = `UPDATE public.outbox SET attempts = attempts + 1, last_attempt_at = now(), retry_delay_ms = 30000,
                     next_retry_at = now() + interval '30 seconds' WHERE org_id = $1 AND id = $2`;
      expect((await relay.query(sql, [a.orgId, claimed[0]?.id])).rowCount).toBe(1);
      expect(await stateOf(() => relay.query(`UPDATE public.outbox SET payload = '{}'`))).toBe('42501');
      await relay.query('ROLLBACK');
    });
  });
});

// ---- constraints -----------------------------------------------------------------------------------------------------------------

describe('incidents', () => {
  const open = (c: Company, number: number, extra: Record<string, unknown> = {}): Promise<string | null> => {
    const row = {
      org_id: c.orgId,
      id: uuidv7(),
      number,
      kind: 'check',
      env_id: c.envId,
      root_check_id: c.checkId,
      severity: 'critical',
      title: 'x',
      started_at: new Date(),
      escalation_policy_snapshot: JSON.stringify(policySnapshot(uuidv7(), [{ type: 'user', userId: c.owner.userId }])),
      ...extra,
    };
    const columns = Object.keys(row);
    return inOrg(c.orgId, () => stateOf(() => app.query(`INSERT INTO public.incidents (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row))));
  };

  it('one open incident per check and environment (one_open_per_check), a new one after the first is resolved', async () => {
    const c = await createCompany(db);
    // The fixture keeps incident 1 open for the check.
    expect(await open(c, 10)).toBe('23505');
    expect(await open(c, 11, { env_id: c.otherEnvId })).toBeNull();
    await commit(c.orgId, `UPDATE incidents SET status = 'resolved', resolved_at = now() WHERE number = 1`);
    expect(await open(c, 12)).toBeNull();
    // The same check in another company is another incident.
    expect(await open(b, 13, { root_check_id: c.checkId })).toBeNull();
  });

  it('one open incident per agent and environment (one_open_per_agent)', async () => {
    const c = await createCompany(db);
    const agent = { kind: 'agent_offline', root_check_id: null, agent_id: c.agentId };
    expect(await open(c, 20, agent)).toBe('23505');
    expect(await open(c, 21, { ...agent, env_id: c.otherEnvId })).toBeNull();
    expect(await open(c, 22, { ...agent, agent_id: uuidv7() })).toBeNull();
  });

  it('kind, agent, rounds, numbers and states agree', async () => {
    const c = await createCompany(db);
    expect(await open(c, 30, { kind: 'agent_offline', root_check_id: null })).toBe('23514');
    expect(await open(c, 31, { agent_id: c.agentId, env_id: c.otherEnvId })).toBe('23514');
    expect(await open(c, 32, { kind: 'agent_offline', root_check_id: null, agent_id: c.agentId, env_id: c.otherEnvId, opened_round_at: new Date() })).toBe('23514');
    expect(await open(c, 1, { env_id: c.otherEnvId })).toBe('23505');
    expect(await open(c, 33, { env_id: c.otherEnvId, status: 'resolved' })).toBe('23514');
    expect(await open(c, 34, { env_id: c.otherEnvId, status: 'acknowledged' })).toBe('23514');
    expect(await open(c, 35, { env_id: c.otherEnvId, escalation_waits: 'later' })).toBe('23514');
    expect(await open(c, 36, { env_id: c.otherEnvId, escalation_level: -1 })).toBe('23514');
    // Q-56, owner: A. The copy of the policy is part of every incident, bounded, and the plan base starts at 0.
    const resolved = { env_id: c.otherEnvId, status: 'resolved', resolved_at: new Date() };
    expect(await open(c, 37, resolved)).toBeNull();
    // open() rolls back: this one is committed, without a plan base, to read what the database made of it.
    await commit(
      c.orgId,
      `INSERT INTO incidents (org_id, id, number, kind, env_id, severity, title, started_at, status, resolved_at, escalation_policy_snapshot)
       VALUES ($1, $2, 42, 'check', $3, 'warning', 'manual', now(), 'resolved', now(), $4)`,
      [c.orgId, uuidv7(), c.otherEnvId, JSON.stringify(adminsSnapshot([c.owner.userId]))],
    );
    const [made] = await db.tenant(c.orgId, ({ query }) => query('SELECT escalation_plan_base, escalation_policy_snapshot FROM incidents WHERE number = 42'));
    expect(made).toEqual({ escalation_plan_base: 0, escalation_policy_snapshot: adminsSnapshot([c.owner.userId]) });
    expect(await open(c, 38, { ...resolved, escalation_policy_snapshot: null })).toBe('23502');
    expect(await open(c, 39, { ...resolved, escalation_policy_snapshot: JSON.stringify({ levels: ['x'.repeat(65_536)] }) })).toBe('23514');
    // Only an object: a list, a string or a JSON null is no copy of a policy.
    for (const [n, copy] of [[43, '[]'], [44, '"admins"'], [45, 'null'], [46, '1']] as const) {
      expect(await open(c, n, { ...resolved, escalation_policy_snapshot: copy }), copy).toBe('23514');
    }
    expect(await open(c, 40, { ...resolved, escalation_plan_base: -1 })).toBe('23514');
    expect(await open(c, 41, { ...resolved, escalation_plan_base: 4 })).toBeNull();
    // Copied at the opening: the app cannot change it afterwards, only the plan base.
    expect(await tryIn(c.orgId, `UPDATE public.incidents SET escalation_policy_snapshot = '{}'`)).toBe('42501');
    expect(await tryIn(c.orgId, `UPDATE public.incidents SET escalation_plan_base = escalation_plan_base + 1`)).toBeNull();
  });

  it('the app never deletes an incident and never changes what opened it', async () => {
    expect(await tryIn(a.orgId, 'DELETE FROM public.incidents')).toBe('42501');
    for (const column of ['number', 'kind', 'env_id', 'root_check_id', 'agent_id', 'started_at', 'opened_round_at']) {
      expect(await tryIn(a.orgId, `UPDATE public.incidents SET ${column} = ${column}`), column).toBe('42501');
    }
  });
});

describe('on-call', () => {
  const schedule = (c: Company, extra: Record<string, unknown>): Promise<string | null> => {
    const row = { org_id: c.orgId, id: uuidv7(), name: 'S', timezone: 'UTC', handoff_dow: 1, handoff_time: '09:00', anchor_date: '2026-01-05', ...extra };
    const columns = Object.keys(row);
    return inOrg(c.orgId, () => stateOf(() => app.query(`INSERT INTO public.schedules (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row))));
  };

  it('the anchor date falls on the handoff day, ISO 1..7 (Q-32); same_person_both_layers is a flag, false by default (Q-40)', async () => {
    expect(await schedule(a, {})).toBeNull();
    expect(await schedule(a, { handoff_dow: 7, anchor_date: '2026-01-11' })).toBeNull();
    expect(await schedule(a, { anchor_date: '2026-01-06' })).toBe('23514');
    expect(await schedule(a, { handoff_dow: 0, anchor_date: '2026-01-04' })).toBe('23514');
    expect(await schedule(a, { handoff_dow: 8 })).toBe('23514');
    expect(await schedule(a, { anchor_date: null })).toBe('23502');
    expect(await schedule(a, { same_person_both_layers: 'sometimes' })).toBe('22P02');
    expect(await schedule(a, { same_person_both_layers: null })).toBe('23502');
    const id = uuidv7();
    await commit(a.orgId, `INSERT INTO schedules (org_id, id, name, timezone, handoff_dow, handoff_time, anchor_date) VALUES ($1, $2, 'D', 'UTC', 1, '09:00', '2026-01-05')`, [
      a.orgId,
      id,
    ]);
    const [made] = await db.tenant(a.orgId, ({ query }) => query('SELECT same_person_both_layers FROM schedules WHERE id = $1', [id]));
    expect(made).toEqual({ same_person_both_layers: false });
  });

  it('the pause between two cycles of a policy is 0 to 1440 minutes, 15 by default (Q-19)', async () => {
    const policy = (extra: Record<string, unknown>): Promise<string | null> => {
      const row = { org_id: a.orgId, id: uuidv7(), name: 'P', ...extra };
      const columns = Object.keys(row);
      return tryIn(a.orgId, `INSERT INTO public.escalation_policies (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
    };
    expect(await policy({ repeat_pause_min: 0 })).toBeNull();
    expect(await policy({ repeat_pause_min: 1440 })).toBeNull();
    expect(await policy({ repeat_pause_min: 1441 })).toBe('23514');
    expect(await policy({ repeat_pause_min: -1 })).toBe('23514');
    expect(await policy({ repeat_pause_min: null })).toBe('23502');
    const id = uuidv7();
    await commit(a.orgId, `INSERT INTO escalation_policies (org_id, id, name) VALUES ($1, $2, 'Q')`, [a.orgId, id]);
    const [made] = await db.tenant(a.orgId, ({ query }) => query('SELECT repeat_pause_min, repeat_times, version FROM escalation_policies WHERE id = $1', [id]));
    expect(made).toEqual({ repeat_pause_min: 15, repeat_times: 0, version: 1 });
  });

  it('members of a layer, the person of an override and of a swap are members of the company', async () => {
    const scheduleId = uuidv7();
    await commit(a.orgId, `INSERT INTO schedules (org_id, id, name, timezone, handoff_dow, handoff_time, anchor_date) VALUES ($1, $2, 'L', 'UTC', 1, '09:00', '2026-01-05')`, [
      a.orgId,
      scheduleId,
    ]);
    const layer = (members: string[]): Promise<string | null> =>
      inOrg(a.orgId, () =>
        stateOf(() =>
          app.query(`INSERT INTO public.schedule_layers (org_id, id, schedule_id, kind, rotation_days, members) VALUES ($1, $2, $3, 'primary', 7, $4)`, [
            a.orgId,
            uuidv7(),
            scheduleId,
            members,
          ]),
        ),
      );
    expect(await layer([a.owner.userId])).toBeNull();
    expect(await layer([a.owner.userId, b.owner.userId])).toBe('23503');
    expect(await layer([])).toBe('23514');
    const override = (userId: string, kind: string, swapId: string | null): Promise<string | null> =>
      inOrg(a.orgId, () =>
        stateOf(() =>
          app.query(
            `INSERT INTO public.schedule_overrides (org_id, id, schedule_id, kind, user_id, starts_at, ends_at, swap_id)
             VALUES ($1, $2, $3, $4, $5, now(), now() + interval '1 hour', $6)`,
            [a.orgId, uuidv7(), scheduleId, kind, userId, swapId],
          ),
        ),
      );
    expect(await override(a.owner.userId, 'swap', 'not-a-uuid-at-all')).toBeNull();
    expect(await override(a.owner.userId, 'swap', null)).toBe('23514');
    expect(await override(a.owner.userId, 'manual', 'x')).toBe('23514');
    expect(await override(b.owner.userId, 'manual', null)).toBe('23503');
  });
});

describe('lists of ids, lookups', () => {
  it('a window, a component and an SLO take services of the own company only, without repetition', async () => {
    const window = (ids: string[]): Promise<string | null> =>
      inOrg(a.orgId, () =>
        stateOf(() =>
          app.query(
            `INSERT INTO public.maintenance_windows (org_id, id, title, starts_at, ends_at, service_ids, message, suppress_alerts)
             VALUES ($1, $2, 'w', now(), now() + interval '1 hour', $3, '', true)`,
            [a.orgId, uuidv7(), ids],
          ),
        ),
      );
    expect(await window([a.serviceId, a.otherServiceId])).toBeNull();
    expect(await window([b.serviceId])).toBe('23503');
    expect(await window([a.serviceId, a.serviceId])).toBe('23503');
    expect(await window([])).toBe('23514');
    expect(await tryIn(a.orgId, 'UPDATE public.slos SET service_ids = array_append(service_ids, $1)', [b.serviceId])).toBe('23503');
    expect(await tryIn(a.orgId, 'UPDATE public.status_components SET service_ids = $1', [[b.serviceId]])).toBe('23503');
    expect(await tryIn(a.orgId, 'UPDATE public.subscribers SET component_ids = $1', [[uuidv7()]])).toBe('23503');
  });

  it('an action token is found by its hash alone, read only', async () => {
    const hash = randomHash();
    await db.tenant(a.orgId, async ({ query }) => {
      const [incident] = await query('SELECT id FROM incidents WHERE number = 1');
      await query('INSERT INTO ack_tokens (org_id, id, incident_id, user_id, token_hash, actions, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
        a.orgId,
        uuidv7(),
        incident?.['id'],
        a.owner.userId,
        hash,
        ['ACK'],
        new Date(Date.now() + 60_000),
      ]);
    });
    await asContext(app, { 'app.lookup_hash': hash.toString('hex') }, async () => {
      expect((await rows<{ org_id: string }>(app, 'SELECT org_id FROM public.ack_tokens')).map((r) => r.org_id)).toEqual([a.orgId]);
      expect((await app.query('UPDATE public.ack_tokens SET used_at = now()')).rowCount).toBe(0);
      expect((await rows(app, 'SELECT 1 FROM public.incidents')).length).toBe(0);
    });
  });

  it('a status page is found by its slug or its verified domain alone, read only', async () => {
    const domain = `status-${uuidv7().slice(-12)}.example.com`;
    const slug = (await db.tenant(a.orgId, ({ query }) => query('SELECT slug FROM status_pages')))[0]?.['slug'] as string;
    const visible = (key: string): Promise<string[]> =>
      asContext(app, { 'app.lookup_public': key }, async () => (await rows<{ org_id: string }>(app, 'SELECT org_id FROM public.status_pages')).map((r) => r.org_id));
    expect(await visible(slug)).toEqual([a.orgId]);
    expect(await visible(slug.slice(0, -1))).toEqual([]);
    await commit(a.orgId, 'UPDATE status_pages SET custom_domain = $1', [domain]);
    expect(await visible(domain)).toEqual([]);
    await commit(a.orgId, 'UPDATE status_pages SET domain_verified_at = now()');
    expect(await visible(domain)).toEqual([a.orgId]);
    // A second company may claim the domain, but cannot verify it while it belongs to the first.
    expect(await tryIn(b.orgId, 'UPDATE public.status_pages SET custom_domain = $1', [domain])).toBeNull();
    expect(await tryIn(b.orgId, 'UPDATE public.status_pages SET custom_domain = $1, domain_verified_at = now()', [domain])).toBe('23505');
    await asContext(app, { 'app.lookup_public': slug }, async () => {
      expect((await app.query(`UPDATE public.status_pages SET name = 'x'`)).rowCount).toBe(0);
      expect((await rows(app, 'SELECT 1 FROM public.status_components')).length).toBe(0);
    });
  });

  it('a verification belongs to its domain: another domain is unverified unless the same change verifies it (status_pages_domain)', async () => {
    const claimer = await createCompany(db);
    const realOwner = await createCompany(db);
    const own = `a-${uuidv7().slice(-12)}.example.com`;
    const victim = `status-${uuidv7().slice(-12)}.victim.example`;
    const page = async (c: Company): Promise<Record<string, unknown> | undefined> =>
      (await db.tenant(c.orgId, ({ query }) => query('SELECT custom_domain, domain_verified_at FROM status_pages')))[0];
    const visible = (key: string): Promise<string[]> =>
      asContext(app, { 'app.lookup_public': key }, async () => (await rows<{ org_id: string }>(app, 'SELECT org_id FROM public.status_pages')).map((r) => r.org_id));

    // The claimer verifies its own domain, then switches the page to a domain of somebody else: the page is unverified again.
    await commit(claimer.orgId, 'UPDATE status_pages SET custom_domain = $1, domain_verified_at = now()', [own]);
    expect((await page(claimer))?.['domain_verified_at']).toBeInstanceOf(Date);
    await commit(claimer.orgId, 'UPDATE status_pages SET custom_domain = $1', [victim]);
    expect(await page(claimer)).toEqual({ custom_domain: victim, domain_verified_at: null });
    expect(await visible(victim)).toEqual([]);
    expect(await visible(own)).toEqual([]);
    // The real owner of the domain claims and verifies it; the page of the claimer stays unverified and blocks nothing.
    await commit(realOwner.orgId, 'UPDATE status_pages SET custom_domain = $1', [victim]);
    await commit(realOwner.orgId, 'UPDATE status_pages SET domain_verified_at = now()');
    expect(await visible(victim)).toEqual([realOwner.orgId]);
    // Repeating the old time is no new verification; a change of both columns keeps the new one; other changes keep it too.
    const when = new Date(Date.now() - 1_000);
    await commit(claimer.orgId, 'UPDATE status_pages SET custom_domain = $1, domain_verified_at = $2', [own, when]);
    expect(await page(claimer)).toEqual({ custom_domain: own, domain_verified_at: when });
    await commit(claimer.orgId, `UPDATE status_pages SET name = 'Renamed', custom_domain = custom_domain`);
    expect(await page(claimer)).toEqual({ custom_domain: own, domain_verified_at: when });
    await commit(claimer.orgId, 'UPDATE status_pages SET custom_domain = $1, domain_verified_at = domain_verified_at', [`b-${own}`]);
    expect(await page(claimer)).toEqual({ custom_domain: `b-${own}`, domain_verified_at: null });
    await commit(claimer.orgId, 'UPDATE status_pages SET custom_domain = NULL');
    expect(await page(claimer)).toEqual({ custom_domain: null, domain_verified_at: null });
  });
});

describe('notification channels', () => {
  it('a config holds references to secrets at any depth, never a value', async () => {
    const config = (value: unknown): Promise<string | null> =>
      tryIn(a.orgId, `INSERT INTO public.notification_channels (org_id, id, type, name, config) VALUES ($1, $2, 'webhook', 'W', $3)`, [
        a.orgId,
        uuidv7(),
        JSON.stringify(value),
      ]);
    const good = [
      { url: 'https://hooks.example.com/x' },
      { url: 'https://hooks.example.com/x', hmac_secret: { secret: 'hook-key' } },
      { chat_id: '-100', topic_id: 3, bot_token: { secret: 'telegram-bot' } },
      { addresses: ['ops@example.invalid'] },
    ];
    for (const value of good) expect(await config(value), JSON.stringify(value)).toBeNull();
    const bad = [
      { token: 'x' },
      { secret: 'x' },
      { bot_token: '123:abc' },
      { bot_token: null },
      { bot_token: { secret: 5 } },
      { hmac_secret: { value: 'x' } },
      { hmac_secret: { secret: 'hook-key', value: 'x' } },
      { headers: { Authorization: 'Bearer x' } },
      { auth: { apiKey: 'x' } },
      { auth: { API_KEY: 'x' } },
      { list: [{ password: 'x' }] },
      { a: { b: { c: { client_secret: 'x' } } } },
      { hmac: 5 },
    ];
    for (const value of bad) expect(await config(value), JSON.stringify(value)).toBe('23514');
  });
});

describe('archived environments (Q-65)', () => {
  it('the app archives and restores, the scheduler and the janitor read only the time, the janitor by environments_archived_at_idx', async () => {
    const c = await createCompany(db);
    const live = async (): Promise<unknown[]> =>
      (await db.tenant(c.orgId, ({ query }) => query('SELECT id FROM environments WHERE archived_at IS NULL ORDER BY id'))).map((r) => r['id']);
    const archived = (): Promise<string[]> =>
      withClient('dozor_system', async (system) =>
        (await rows<{ id: string }>(system, 'SELECT id FROM public.environments WHERE archived_at IS NOT NULL AND org_id = $1', [c.orgId])).map((r) => r.id),
      );
    await commit(c.orgId, 'UPDATE environments SET archived_at = now() WHERE id = $1', [c.otherEnvId]);
    expect(await live()).toEqual([c.envId]);
    expect(await archived()).toEqual([c.otherEnvId]);
    await withClient('dozor_system', async (system) => {
      expect(await planOf(system, `SELECT org_id, id FROM public.environments WHERE archived_at < now() - interval '30 days'`)).toMatch(
        /environments_archived_at_idx/,
      );
      expect(await stateOf(() => system.query('SELECT name FROM public.environments LIMIT 1'))).toBe('42501');
      expect(await stateOf(() => system.query('UPDATE public.environments SET archived_at = NULL'))).toBe('42501');
    });
    await commit(c.orgId, 'UPDATE environments SET archived_at = NULL WHERE id = $1', [c.otherEnvId]);
    expect(await archived()).toEqual([]);
    expect((await live()).length).toBe(2);
    // A new environment is never archived: the app cannot insert the time.
    expect(
      await tryIn(c.orgId, `INSERT INTO public.environments (org_id, id, name, key, oncall_enabled, archived_at) VALUES ($1, $2, 'Z', 'z', false, now())`, [
        c.orgId,
        uuidv7(),
      ]),
    ).toBe('42501');
    const indexes = await rows<{ def: string }>(owner, `SELECT pg_get_indexdef('public.environments_archived_at_idx'::regclass) AS def`);
    expect(indexes[0]?.def).toMatch(/\(archived_at\) WHERE \(archived_at IS NOT NULL\)$/);
  });
});
