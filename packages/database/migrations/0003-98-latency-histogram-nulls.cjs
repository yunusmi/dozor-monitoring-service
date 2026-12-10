'use strict';
// The latency histograms of the hourly and daily aggregates without the results that have no latency (T-323, found during the T-201
// review). Timescale's histogram() is not strict and takes no care of a NULL argument: a timeout or a no_data row (latency_ms NULL) is
// counted in the bucket of whatever latency the scan evaluated before it, also one of another check, environment or bucket. Seen on
// Timescale of the stand: an hour of 9 timeouts and no answer had all 9 in the 5000 ms bucket of an answer of another environment. So the
// excess over latency_count tells how many such rows a histogram holds, never where: no reader can take them out. The aggregates are made
// again with `FILTER (WHERE latency_ms IS NOT NULL)` on the histogram; every other column, the bucket width, real time, the refresh and
// retention policies, the views by app.org_id (the template of 0002-01) and their grants are as 0002-01 made them. down makes the
// definition of 0002-01 again. A continuous aggregate cannot be altered, only dropped and made again; the 1m aggregate has no histogram
// and stays.
//
// HISTORY (no CASCADE: a view depending on these fails the migration instead of being dropped silently). The aggregates are made again
// WITH NO DATA (a migration runs in one transaction, where neither WITH DATA nor refresh_continuous_aggregate may run). Until their first
// materialisation real time reads every raw row. The refresh policies only cover the last 3 days (hours) and 7 days (days): right after
// this migration, as dozor_owner and outside a transaction, run once
//   CALL refresh_continuous_aggregate('public.check_results_1h', NULL, NULL);
//   CALL refresh_continuous_aggregate('public.uptime_daily', NULL, NULL);
// which rebuilds them from the raw results still kept (30 days). The materialised hours and days older than the raw retention (the
// aggregates are kept 400 days) are lost: they cannot be computed again. The same holds for down.
const { ORG, migration } = require('../config/migration.cjs');

const AGGREGATE_COLUMNS = 'bucket, org_id, check_id, env_id, total, failed, no_data, latency_sum, latency_count, latency_max';
/** 0002-01: the NULL latencies land in an arbitrary bucket. */
const OLD_HISTOGRAM = 'histogram(latency_ms, 0, 10000, 100) AS latency_histogram';
/** 100 buckets of 100 ms from 0 to 10 s, one below and one above, of the results that have a latency only. */
const HISTOGRAM = 'histogram(latency_ms, 0, 10000, 100) FILTER (WHERE latency_ms IS NOT NULL) AS latency_histogram';

const aggregate = (name, width, histogram) =>
  `CREATE MATERIALIZED VIEW public.${name} WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
     SELECT time_bucket('${width}', time) AS bucket, org_id, check_id, env_id, count(*) AS total,
            count(*) FILTER (WHERE outcome = 'fail') AS failed, count(*) FILTER (WHERE outcome = 'no_data') AS no_data,
            sum(latency_ms) AS latency_sum, count(latency_ms) AS latency_count, max(latency_ms) AS latency_max, ${histogram}
       FROM public.check_results GROUP BY 1, 2, 3, 4 WITH NO DATA;`;

const ofOrg = (view, source) =>
  `CREATE VIEW public.${view} WITH (security_barrier) AS SELECT ${AGGREGATE_COLUMNS}, latency_histogram FROM public.${source} WHERE org_id = ${ORG};`;

/** Both aggregates, their policies (as 0002-01), their views by app.org_id and the right of the app on them. */
const make = (histogram) =>
  `${aggregate('check_results_1h', '1 hour', histogram)}
   ${aggregate('uptime_daily', '1 day', histogram)}
   SELECT add_continuous_aggregate_policy('public.check_results_1h', start_offset => INTERVAL '3 days', end_offset => INTERVAL '1 hour',
     schedule_interval => INTERVAL '30 minutes');
   SELECT add_continuous_aggregate_policy('public.uptime_daily', start_offset => INTERVAL '7 days', end_offset => INTERVAL '1 hour',
     schedule_interval => INTERVAL '1 hour');
   SELECT add_retention_policy('public.check_results_1h', INTERVAL '400 days');
   SELECT add_retention_policy('public.uptime_daily', INTERVAL '400 days');
   ${ofOrg('check_results_1h_of_org', 'check_results_1h')}
   ${ofOrg('uptime_daily_of_org', 'uptime_daily')}
   GRANT SELECT ON public.check_results_1h_of_org, public.uptime_daily_of_org TO dozor_app;`;

const DROP = `DROP VIEW public.uptime_daily_of_org, public.check_results_1h_of_org;
   DROP MATERIALIZED VIEW public.uptime_daily;
   DROP MATERIALIZED VIEW public.check_results_1h;`;

module.exports = migration(__filename, {
  up: [DROP, make(HISTOGRAM)],
  down: [DROP, make(OLD_HISTOGRAM)],
});
