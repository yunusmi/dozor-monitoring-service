// The declared rights of the operator area (T-197, Q-98): its four tables, the aggregate functions of dozor_stats and what they read.
// The catalog test compares all of it with pg_catalog in both directions.
import type { AreaAccess, PolicyAccess } from '../../client/area.ts';

const OPERATOR = 'app.operator_id';
const op = (command: PolicyAccess['command'], ...settings: string[]): PolicyAccess => ({ command, settings, role: 'dozor_operator' });

/** The functions of migration 0004-25: SECURITY DEFINER, owned by dozor_stats, EXECUTE for dozor_operator only. */
export const STATS_FUNCTIONS = [
  'public.stats_check_load()',
  'public.stats_companies(p_region text, p_since timestamp with time zone, p_after uuid, p_limit integer)',
  'public.stats_deliveries(p_since timestamp with time zone)',
  'public.stats_health(p_late_before timestamp with time zone)',
  'public.stats_outbox(p_late_before timestamp with time zone)',
  'public.stats_signup_signals(p_since timestamp with time zone, p_first_window interval, p_after uuid, p_limit integer)',
  'public.stats_totals(p_new_since timestamp with time zone, p_active_since timestamp with time zone)',
] as const;

/** Exactly the columns those functions read (0004-25 READS): dozor_stats has SELECT on these and nothing else. */
export const STATS_READS: Readonly<Record<string, readonly string[]>> = {
  orgs: ['id', 'name', 'slug', 'region', 'created_at', 'deletion_requested_at'],
  memberships: ['org_id', 'user_id'],
  sessions: ['user_id', 'last_seen_at'],
  audit_log: ['org_id', 'at'],
  checks: ['org_id', 'service_id', 'run_from', 'env_ids', 'interval_s', 'created_at'],
  service_envs: ['org_id', 'service_id', 'enabled'],
  agents: ['status'],
  incidents: ['org_id', 'started_at'],
  incident_alerts: ['org_id', 'first_at', 'count'],
  outbox: ['kind', 'status', 'payload', 'created_at', 'due_at', 'next_retry_at'],
  check_due: ['due_at'],
  org_signups: ['org_id', 'ip', 'created_at'],
};

export const access: AreaAccess = {
  tables: {
    // The registry (Q-24): looked up by the SHA-256 of a credential, read and written in the scope of an operator. No DELETE.
    operators: {
      policies: {
        lookup_hash: op('SELECT', 'app.lookup_hash'),
        operator_read: op('SELECT', OPERATOR),
        operator_issue: op('INSERT', OPERATOR),
        operator_update: op('UPDATE', OPERATOR),
      },
      app: {},
      system: {},
      operator: { select: 'all', insert: ['id', 'name', 'credential_hash'], update: ['name', 'credential_hash', 'disabled_at'] },
      key: 'id',
    },
    // Append only: an operator writes in its own name; a trigger refuses UPDATE, DELETE and TRUNCATE to everybody.
    operator_audit_log: {
      policies: { operator_read: op('SELECT', OPERATOR), operator_append: op('INSERT', OPERATOR) },
      app: {},
      system: {},
      operator: { select: 'all', insert: ['id', 'operator_id', 'action', 'object_type', 'object_id', 'org_id', 'diff'] },
      key: 'operator_id',
    },
    // Set and cleared by the operator side; a flag cleared by another operator cannot be changed.
    abuse_flags: {
      policies: { operator_read: op('SELECT', OPERATOR), operator_flag: op('INSERT', OPERATOR), operator_clear: op('UPDATE', OPERATOR) },
      app: {},
      system: {},
      operator: { select: 'all', insert: ['org_id', 'flag'], update: ['cleared_at', 'cleared_by'] },
    },
    // Written by the API in the scope of the new company, never read back by it; read by dozor_stats; deleted after 90 days by the janitor.
    org_signups: {
      policies: { tenant_append: { command: 'INSERT', settings: ['app.org_id'] } },
      app: { insert: ['org_id', 'ip'] },
      system: { select: ['org_id', 'created_at'], delete: true },
    },
  },
  withoutRls: {},
  functions: ['public.operator_audit_append_only()', 'public.org_signups_delete_expired_only()'],
  definers: STATS_FUNCTIONS,
  statsReads: STATS_READS,
};
