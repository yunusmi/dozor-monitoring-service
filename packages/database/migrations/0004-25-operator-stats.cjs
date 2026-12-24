'use strict';
// Cross-company aggregates for the operator panel (T-197; Q-98, owner 2026-12-20): the KPIs and the company list of Q5, the database part
// of Q4, and the sign-up signals of BUSINESS_LOGIC 12. dozor_operator has no right on any table of a company; it reads only through the
// functions below. Each one is:
//   - SECURITY DEFINER, owned by dozor_stats (NOLOGIN, NO BYPASSRLS), search_path pinned to pg_catalog, pg_temp, every name qualified;
//   - EXECUTE for dozor_operator only (not PUBLIC, not dozor_app, not dozor_system);
//   - STABLE plpgsql that checks its arguments (22023 for a NULL, an infinite time, a bad region or limit) and returns counts and other
//     aggregates only, plus the id, name and slug of a company and its region and creation time (the Q5 list shows them). Never a check, a
//     person, an address, a message or a payload.
// dozor_stats sees the rows through one policy per table it reads, `stats_read` FOR SELECT TO dozor_stats USING (true), and reads only the
// columns granted below (SELECT, nothing else). The owner is a member of dozor_stats WITH INHERIT FALSE, SET TRUE (provisioning, not here):
// ALTER FUNCTION ... OWNER TO dozor_stats needs SET; INHERIT FALSE keeps its rights and policies away from the owner. dozor_stats gets
// CREATE on schema public only for the moment of that ALTER, in this transaction. The down drops the functions as the owner of the schema.
// What the numbers mean (the panel decides what is "active", "noisy" or "suspicious": the thresholds are not decided, Q5 and BUSINESS_LOGIC 12):
//   stats_totals          companies; created since p_new_since; asking for deletion; "active since p_active_since" in two measures: a member
//                         with a session seen since then (sessions.last_seen_at), and an audit entry since then (a change was made).
//   stats_companies       one page of companies by id (p_after: the last id of the previous page, NULL for the first; 1 to 500 rows), of a
//                         region or 'all': members, checks, incidents started since p_since, alerts since p_since (sum of
//                         incident_alerts.count of the alerts first seen since then), the last session seen of any member (in any of the
//                         member's companies) and the last audit entry.
//   stats_check_load      per region of the companies: checks, and the planned runs per minute: for every check 60 / interval_s x locations
//                         (run_from) x environments (env_ids, or the enabled environments of its service when NULL); heartbeats have no
//                         location and add nothing; paused cloud runs are not subtracted.
//   stats_deliveries      deliveries of alerts (outbox rows of the fan-out, payload source 'delivery') made since p_since, per channel
//                         (email, push, telegram, webhook, anything else as 'other') and status.
//   stats_outbox          pending outbox rows per kind (realtime excluded) and how many of them were due before p_late_before.
//   stats_health          agents of all companies and how many are online; check_due rows due before p_late_before (the scheduler lags).
//   stats_signup_signals  companies created since p_since, one page by id: whether the sign-up address is known, how many companies were
//                         created from the same address key (an IPv4 address, an IPv6 /64) since p_since (NULL when unknown; addresses go
//                         after 90 days), and how many of the company's checks (still existing) were created within p_first_window.
// DEPLOY NOTE: outbox_deliveries_created_idx is a plain CREATE INDEX inside the transaction of the migration (the frame): SHARE on the outbox
// is held until it commits, so new notifications and delivery results wait meanwhile. The outbox is kept forever (Q-141): run it in a quiet
// window, like 0003-21.
// Deploy order: the roles and 0004-24 first; nothing running calls these functions yet (T-198 will). Rollback: the down takes back the
// functions, policies, grants and the index; no data changes.
const { migration } = require('../config/migration.cjs');

/** What dozor_stats may read, and nothing else: table -> columns. Each table also gets the policy stats_read. */
const READS = {
  orgs: 'id, name, slug, region, created_at, deletion_requested_at',
  memberships: 'org_id, user_id',
  sessions: 'user_id, last_seen_at',
  audit_log: 'org_id, at',
  checks: 'org_id, service_id, run_from, env_ids, interval_s, created_at',
  service_envs: 'org_id, service_id, enabled',
  agents: 'status',
  incidents: 'org_id, started_at',
  incident_alerts: 'org_id, first_at, count',
  outbox: 'kind, status, payload, created_at, due_at, next_retry_at',
  check_due: 'due_at',
  org_signups: 'org_id, ip, created_at',
};
const FRAME = 'LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp';
/** A refusal of a bad argument, 22023. */
const refuse = (name, what) => `RAISE EXCEPTION USING ERRCODE = 'invalid_parameter_value', MESSAGE = '${name}: ${what}';`;
const finite = (name, ...args) =>
  `IF ${args.map((a) => `${a} IS NULL OR NOT isfinite(${a})`).join(' OR ')} THEN ${refuse(name, 'finite times are required')} END IF;`;
const page = (name) =>
  `IF p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN ${refuse(name, 'p_limit is 1 to 500')} END IF;`;
/** The key sign-ups are grouped by, as signupAddressKey of the API: an IPv4 address, an IPv6 /64. */
const addressKey = (ip) => `network(set_masklen(${ip}, CASE family(${ip}) WHEN 4 THEN 32 ELSE 64 END))`;

const FUNCTIONS = [
  {
    signature: 'public.stats_totals(timestamp with time zone, timestamp with time zone)',
    sql: `CREATE FUNCTION public.stats_totals(p_new_since timestamptz, p_active_since timestamptz)
     RETURNS TABLE (companies bigint, companies_new bigint, companies_deleting bigint, companies_active_members bigint, companies_active_audit bigint)
     ${FRAME} AS $fn$
     #variable_conflict use_column
     BEGIN
       ${finite('stats_totals', 'p_new_since', 'p_active_since')}
       RETURN QUERY
       SELECT count(*), count(*) FILTER (WHERE o.created_at >= p_new_since), count(*) FILTER (WHERE o.deletion_requested_at IS NOT NULL),
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM public.memberships m JOIN public.sessions s ON s.user_id = m.user_id
                                              WHERE m.org_id = o.id AND s.last_seen_at >= p_active_since)),
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM public.audit_log a WHERE a.org_id = o.id AND a.at >= p_active_since))
         FROM public.orgs o;
     END $fn$;`,
  },
  {
    signature: 'public.stats_companies(text, timestamp with time zone, uuid, integer)',
    sql: `CREATE FUNCTION public.stats_companies(p_region text, p_since timestamptz, p_after uuid, p_limit integer)
     RETURNS TABLE (org_id uuid, name text, slug text, region text, created_at timestamptz, deleting boolean, members bigint, checks bigint,
                    incidents bigint, alerts bigint, last_seen_at timestamptz, last_audit_at timestamptz)
     ${FRAME} AS $fn$
     #variable_conflict use_column
     BEGIN
       IF p_region IS NULL OR p_region NOT IN ('all', 'ru', 'eu') THEN ${refuse('stats_companies', 'p_region is all, ru or eu')} END IF;
       ${finite('stats_companies', 'p_since')}
       ${page('stats_companies')}
       RETURN QUERY
       SELECT o.id, o.name, o.slug, o.region, o.created_at, o.deletion_requested_at IS NOT NULL,
              (SELECT count(*) FROM public.memberships m WHERE m.org_id = o.id),
              (SELECT count(*) FROM public.checks c WHERE c.org_id = o.id),
              (SELECT count(*) FROM public.incidents i WHERE i.org_id = o.id AND i.started_at >= p_since),
              (SELECT coalesce(sum(a.count), 0)::bigint FROM public.incident_alerts a WHERE a.org_id = o.id AND a.first_at >= p_since),
              (SELECT max(s.last_seen_at) FROM public.memberships m JOIN public.sessions s ON s.user_id = m.user_id WHERE m.org_id = o.id),
              (SELECT max(e.at) FROM public.audit_log e WHERE e.org_id = o.id)
         FROM public.orgs o
        WHERE (p_region = 'all' OR o.region = p_region) AND (p_after IS NULL OR o.id > p_after)
        ORDER BY o.id
        LIMIT p_limit;
     END $fn$;`,
  },
  {
    signature: 'public.stats_check_load()',
    sql: `CREATE FUNCTION public.stats_check_load()
     RETURNS TABLE (region text, checks bigint, runs_per_minute numeric)
     ${FRAME} AS $fn$
     #variable_conflict use_column
     BEGIN
       RETURN QUERY
       SELECT o.region, count(c.org_id),
              coalesce(sum(60.0 / c.interval_s * cardinality(c.run_from) * coalesce(cardinality(c.env_ids),
                (SELECT count(*) FROM public.service_envs e WHERE e.org_id = c.org_id AND e.service_id = c.service_id AND e.enabled))), 0)
         FROM public.orgs o LEFT JOIN public.checks c ON c.org_id = o.id
        GROUP BY o.region;
     END $fn$;`,
  },
  {
    signature: 'public.stats_deliveries(timestamp with time zone)',
    sql: `CREATE FUNCTION public.stats_deliveries(p_since timestamptz)
     RETURNS TABLE (channel text, status text, deliveries bigint)
     ${FRAME} AS $fn$
     #variable_conflict use_column
     BEGIN
       ${finite('stats_deliveries', 'p_since')}
       RETURN QUERY
       SELECT CASE WHEN x.payload->>'channel' IN ('email', 'push', 'telegram', 'webhook') THEN x.payload->>'channel' ELSE 'other' END, x.status, count(*)
         FROM public.outbox x
        WHERE x.payload->>'source' = 'delivery' AND x.created_at >= p_since
        GROUP BY 1, 2;
     END $fn$;`,
  },
  {
    signature: 'public.stats_outbox(timestamp with time zone)',
    sql: `CREATE FUNCTION public.stats_outbox(p_late_before timestamptz)
     RETURNS TABLE (kind text, pending bigint, late bigint)
     ${FRAME} AS $fn$
     #variable_conflict use_column
     BEGIN
       ${finite('stats_outbox', 'p_late_before')}
       RETURN QUERY
       SELECT x.kind, count(*), count(*) FILTER (WHERE coalesce(x.next_retry_at, x.due_at, x.created_at) < p_late_before)
         FROM public.outbox x
        WHERE x.status = 'pending' AND x.kind <> 'realtime'
        GROUP BY x.kind;
     END $fn$;`,
  },
  {
    signature: 'public.stats_health(timestamp with time zone)',
    sql: `CREATE FUNCTION public.stats_health(p_late_before timestamptz)
     RETURNS TABLE (agents bigint, agents_online bigint, checks_due_late bigint)
     ${FRAME} AS $fn$
     #variable_conflict use_column
     BEGIN
       ${finite('stats_health', 'p_late_before')}
       RETURN QUERY
       SELECT (SELECT count(*) FROM public.agents g), (SELECT count(*) FROM public.agents g WHERE g.status = 'online'),
              (SELECT count(*) FROM public.check_due d WHERE d.due_at < p_late_before);
     END $fn$;`,
  },
  {
    signature: 'public.stats_signup_signals(timestamp with time zone, interval, uuid, integer)',
    sql: `CREATE FUNCTION public.stats_signup_signals(p_since timestamptz, p_first_window interval, p_after uuid, p_limit integer)
     RETURNS TABLE (org_id uuid, created_at timestamptz, has_address boolean, companies_from_address bigint, checks_in_first_window bigint)
     ${FRAME} AS $fn$
     #variable_conflict use_column
     BEGIN
       ${finite('stats_signup_signals', 'p_since')}
       IF p_first_window IS NULL OR NOT isfinite(p_first_window) OR p_first_window <= interval '0' THEN
         ${refuse('stats_signup_signals', 'p_first_window is a positive interval')}
       END IF;
       ${page('stats_signup_signals')}
       RETURN QUERY
       SELECT o.id, o.created_at, g.ip IS NOT NULL,
              CASE WHEN g.ip IS NULL THEN NULL ELSE
                (SELECT count(*) FROM public.org_signups h WHERE h.created_at >= p_since AND ${addressKey('h.ip')} = ${addressKey('g.ip')}) END,
              (SELECT count(*) FROM public.checks c WHERE c.org_id = o.id AND c.created_at < o.created_at + p_first_window)
         FROM public.orgs o LEFT JOIN public.org_signups g ON g.org_id = o.id
        WHERE o.created_at >= p_since AND (p_after IS NULL OR o.id > p_after)
        ORDER BY o.id
        LIMIT p_limit;
     END $fn$;`,
  },
];

module.exports = migration(__filename, {
  up: [
    `CREATE INDEX outbox_deliveries_created_idx ON public.outbox (created_at) WHERE payload->>'source' = 'delivery';`,
    Object.entries(READS)
      .map(
        ([table, columns]) => `GRANT SELECT (${columns}) ON public.${table} TO dozor_stats;
     CREATE POLICY stats_read ON public.${table} FOR SELECT TO dozor_stats USING (true);`,
      )
      .join('\n     '),
    ...FUNCTIONS.map(
      (f) => `${f.sql}
     REVOKE ALL ON FUNCTION ${f.signature} FROM PUBLIC;
     GRANT EXECUTE ON FUNCTION ${f.signature} TO dozor_operator;`,
    ),
    `GRANT CREATE ON SCHEMA public TO dozor_stats;
     ${FUNCTIONS.map((f) => `ALTER FUNCTION ${f.signature} OWNER TO dozor_stats;`).join('\n     ')}
     REVOKE CREATE ON SCHEMA public FROM dozor_stats;`,
  ],
  down: [
    FUNCTIONS.map((f) => `DROP FUNCTION ${f.signature};`).join('\n     '),
    Object.entries(READS)
      .map(
        ([table, columns]) => `DROP POLICY stats_read ON public.${table};
     REVOKE SELECT (${columns}) ON public.${table} FROM dozor_stats;`,
      )
      .join('\n     '),
    `DROP INDEX public.outbox_deliveries_created_idx;`,
  ],
});
