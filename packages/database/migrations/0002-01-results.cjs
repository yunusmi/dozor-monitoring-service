'use strict';
// Results of checks (Q-49 variant a): a Timescale hypertable WITHOUT row level security and without any right of dozor_app on it, its chunks,
// its aggregates and their internal tables. The app reads and writes only security-barrier views that keep the rows of app.org_id, all made by
// one template. Next to it the plain tenant tables of the scheduler and the round engine: due times, rounds with their verdict, the cursor of
// the decided rounds, and the signals of heartbeat jobs.
const { NOW, ORG, TIME, migration, rls, tenantPolicy } = require('../config/migration.cjs');

const orgId = (table) => `org_id uuid NOT NULL CONSTRAINT ${table}_org_fkey REFERENCES public.orgs (id) ON DELETE CASCADE`;
const ofCheck = (table) =>
  `CONSTRAINT ${table}_check_fkey FOREIGN KEY (org_id, check_id) REFERENCES public.checks (org_id, id) ON DELETE CASCADE`;
const ofEnv = (table) =>
  `CONSTRAINT ${table}_env_fkey FOREIGN KEY (org_id, env_id) REFERENCES public.environments (org_id, id) ON DELETE CASCADE`;

/**
 * The one template of every view over the results: the rows of the company of the transaction, nothing without it, an error for a malformed
 * one. security_barrier keeps conditions of the caller (leaky functions included) behind this one. The owner reads the hypertable, which has
 * no RLS; a view never joins a table with FORCE row level security (the owner would see nothing there).
 */
const ofOrg = (view, source, columns, insertable) =>
  `CREATE VIEW public.${view} WITH (security_barrier) AS SELECT ${columns} FROM public.${source} WHERE org_id = ${ORG}` +
  (insertable ? ' WITH CASCADED CHECK OPTION;' : ';');

const RESULT_COLUMNS = 'time, org_id, check_id, env_id, location, round_at, outcome, latency_ms, status, error, payload';
const AGGREGATE_COLUMNS = 'bucket, org_id, check_id, env_id, total, failed, no_data, latency_sum, latency_count, latency_max';
// 100 buckets of 100 ms from 0 to 10 s, one below and one above: p95 of an hour or a day, approximately (Timescale `histogram`).
const HISTOGRAM = 'histogram(latency_ms, 0, 10000, 100) AS latency_histogram';
const aggregate = (name, width, histogram) =>
  `CREATE MATERIALIZED VIEW public.${name} WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
     SELECT time_bucket('${width}', time) AS bucket, org_id, check_id, env_id, count(*) AS total,
            count(*) FILTER (WHERE outcome = 'fail') AS failed, count(*) FILTER (WHERE outcome = 'no_data') AS no_data,
            sum(latency_ms) AS latency_sum, count(latency_ms) AS latency_count, max(latency_ms) AS latency_max${histogram ? `, ${HISTOGRAM}` : ''}
       FROM public.check_results GROUP BY 1, 2, 3, 4 WITH NO DATA;`;

module.exports = migration(__filename, {
  up: [
    // When a check runs next. The scheduler (dozor_system) claims due rows with FOR UPDATE SKIP LOCKED, which needs an UPDATE right: it may
    // change due_at only. It also adds the row of a check that has none, so a check made by any path is scheduled.
    `CREATE TABLE public.check_due (
       ${orgId('check_due')},
       check_id uuid NOT NULL,
       due_at ${TIME} NOT NULL,
       CONSTRAINT check_due_pkey PRIMARY KEY (org_id, check_id),
       ${ofCheck('check_due')}
     );
     CREATE INDEX check_due_due_at_idx ON public.check_due (due_at);
     ${rls('check_due')}
     ${tenantPolicy('check_due')}
     GRANT SELECT, INSERT (org_id, check_id, due_at), UPDATE (due_at) ON public.check_due TO dozor_app;
     GRANT SELECT, INSERT (org_id, check_id, due_at), UPDATE (due_at) ON public.check_due TO dozor_system;`,

    // A round is one scheduled run of a check in one environment (core/incidents Round). The verdict is written once, in the same
    // transaction as the cursor; null while the round is not decided. A decided verdict never changes (check_round_verdict_once), on top of
    // the compare-and-set of the engine. The deadline sweep of the worker (dozor_system) finds the undecided rounds past their deadline in
    // all companies by check_rounds_deadline_idx; it reads the keys of a round, never what was expected.
    `CREATE TABLE public.check_rounds (
       ${orgId('check_rounds')},
       check_id uuid NOT NULL,
       env_id uuid NOT NULL,
       at ${TIME} NOT NULL,
       deadline_at ${TIME} NOT NULL,
       expected jsonb NOT NULL CONSTRAINT check_rounds_expected_check
         CHECK (jsonb_typeof(expected) = 'array' AND octet_length(expected::text) <= 65536),
       verdict text CONSTRAINT check_rounds_verdict_check CHECK (verdict IN ('fail', 'unconfirmed', 'ok', 'blind')),
       CONSTRAINT check_rounds_pkey PRIMARY KEY (org_id, check_id, env_id, at),
       ${ofCheck('check_rounds')},
       ${ofEnv('check_rounds')},
       CONSTRAINT check_rounds_deadline_check CHECK (deadline_at >= at)
     );
     CREATE INDEX check_rounds_env_idx ON public.check_rounds (org_id, env_id);
     CREATE INDEX check_rounds_deadline_idx ON public.check_rounds (deadline_at) WHERE verdict IS NULL;
     CREATE FUNCTION public.check_round_verdict_once() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
     BEGIN
       IF OLD.verdict IS NOT NULL AND NEW.verdict IS DISTINCT FROM OLD.verdict THEN
         RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'the verdict of a round is written once', TABLE = 'check_rounds',
           CONSTRAINT = 'check_rounds_verdict_once';
       END IF;
       RETURN NEW;
     END $fn$;
     REVOKE ALL ON FUNCTION public.check_round_verdict_once() FROM PUBLIC;
     CREATE TRIGGER check_rounds_verdict_once BEFORE UPDATE OF verdict ON public.check_rounds
       FOR EACH ROW EXECUTE FUNCTION public.check_round_verdict_once();
     ${rls('check_rounds')}
     ${tenantPolicy('check_rounds')}
     GRANT SELECT, INSERT (org_id, check_id, env_id, at, deadline_at, expected, verdict), UPDATE (verdict), DELETE
       ON public.check_rounds TO dozor_app;
     GRANT SELECT (org_id, check_id, env_id, at, deadline_at, verdict) ON public.check_rounds TO dozor_system;`,

    // The newest decided round of a check in an environment (core/incidents RoundCursor.lastRoundAt), moved by compare-and-set.
    `CREATE TABLE public.round_cursors (
       ${orgId('round_cursors')},
       check_id uuid NOT NULL,
       env_id uuid NOT NULL,
       last_round_at ${TIME} NOT NULL,
       CONSTRAINT round_cursors_pkey PRIMARY KEY (org_id, check_id, env_id),
       ${ofCheck('round_cursors')},
       ${ofEnv('round_cursors')}
     );
     CREATE INDEX round_cursors_env_idx ON public.round_cursors (org_id, env_id);
     ${rls('round_cursors')}
     ${tenantPolicy('round_cursors')}
     GRANT SELECT, INSERT (org_id, check_id, env_id, last_round_at), UPDATE (last_round_at), DELETE ON public.round_cursors TO dozor_app;`,

    // Signals of a heartbeat job, with the time of the database.
    `CREATE TABLE public.heartbeat_runs (
       ${orgId('heartbeat_runs')},
       id uuid NOT NULL,
       check_id uuid NOT NULL,
       event text NOT NULL CONSTRAINT heartbeat_runs_event_check CHECK (event IN ('ping', 'start', 'finish', 'fail')),
       at ${NOW},
       CONSTRAINT heartbeat_runs_pkey PRIMARY KEY (org_id, id),
       ${ofCheck('heartbeat_runs')}
     );
     CREATE INDEX heartbeat_runs_check_idx ON public.heartbeat_runs (org_id, check_id, at DESC);
     ${rls('heartbeat_runs')}
     ${tenantPolicy('heartbeat_runs')}
     GRANT SELECT, INSERT (org_id, id, check_id, event), DELETE ON public.heartbeat_runs TO dozor_app;`,

    // The hypertable. No foreign key: a result outlives its check until the retention drops it, and a cascade would rewrite chunks.
    // outcome is three-valued (core/incidents RunOutcome); round_at is the round the result belongs to, null for a run outside the schedule.
    `CREATE TABLE public.check_results (
       time ${TIME} NOT NULL,
       org_id uuid NOT NULL,
       check_id uuid NOT NULL,
       env_id uuid NOT NULL,
       location text NOT NULL CONSTRAINT check_results_location_check CHECK (length(location) BETWEEN 1 AND 64),
       round_at ${TIME},
       outcome text NOT NULL CONSTRAINT check_results_outcome_check CHECK (outcome IN ('ok', 'fail', 'no_data')),
       latency_ms integer CONSTRAINT check_results_latency_check CHECK (latency_ms BETWEEN 0 AND 600000),
       status integer,
       error text CONSTRAINT check_results_error_check CHECK (length(error) <= 1000),
       payload jsonb CONSTRAINT check_results_payload_check CHECK (octet_length(payload::text) <= 65536)
     );
     SELECT create_hypertable('public.check_results', by_range('time', INTERVAL '1 day'));
     CREATE INDEX check_results_check_idx ON public.check_results (org_id, check_id, env_id, time DESC);
     ALTER TABLE public.check_results SET (timescaledb.compress, timescaledb.compress_segmentby = 'org_id, check_id, env_id',
       timescaledb.compress_orderby = 'time DESC');
     SELECT add_compression_policy('public.check_results', INTERVAL '7 days');
     SELECT add_retention_policy('public.check_results', INTERVAL '30 days');`,

    // Aggregates over the raw results, real time (the newest buckets come from the raw rows until the policy materialises them). Each is
    // refreshed by a policy of the owner over a window that the retention of the raw rows never reaches.
    `${aggregate('check_results_1m', '1 minute', false)}
     ${aggregate('check_results_1h', '1 hour', true)}
     ${aggregate('uptime_daily', '1 day', true)}
     SELECT add_continuous_aggregate_policy('public.check_results_1m', start_offset => INTERVAL '2 hours', end_offset => INTERVAL '1 minute',
       schedule_interval => INTERVAL '1 minute');
     SELECT add_continuous_aggregate_policy('public.check_results_1h', start_offset => INTERVAL '3 days', end_offset => INTERVAL '1 hour',
       schedule_interval => INTERVAL '30 minutes');
     SELECT add_continuous_aggregate_policy('public.uptime_daily', start_offset => INTERVAL '7 days', end_offset => INTERVAL '1 hour',
       schedule_interval => INTERVAL '1 hour');
     SELECT add_retention_policy('public.check_results_1m', INTERVAL '30 days');
     SELECT add_retention_policy('public.check_results_1h', INTERVAL '400 days');
     SELECT add_retention_policy('public.uptime_daily', INTERVAL '400 days');`,

    `${ofOrg('check_results_of_org', 'check_results', RESULT_COLUMNS, true)}
     ${ofOrg('check_results_1m_of_org', 'check_results_1m', AGGREGATE_COLUMNS, false)}
     ${ofOrg('check_results_1h_of_org', 'check_results_1h', `${AGGREGATE_COLUMNS}, latency_histogram`, false)}
     ${ofOrg('uptime_daily_of_org', 'uptime_daily', `${AGGREGATE_COLUMNS}, latency_histogram`, false)}
     GRANT SELECT, INSERT ON public.check_results_of_org TO dozor_app;
     GRANT SELECT ON public.check_results_1m_of_org, public.check_results_1h_of_org, public.uptime_daily_of_org TO dozor_app;`,
  ],
  down: [
    `DROP VIEW public.uptime_daily_of_org, public.check_results_1h_of_org, public.check_results_1m_of_org, public.check_results_of_org;
     DROP MATERIALIZED VIEW public.uptime_daily;
     DROP MATERIALIZED VIEW public.check_results_1h;
     DROP MATERIALIZED VIEW public.check_results_1m;
     DROP TABLE public.check_results;
     DROP TABLE public.heartbeat_runs, public.round_cursors, public.check_rounds, public.check_due;
     DROP FUNCTION public.check_round_verdict_once();`,
  ],
});
