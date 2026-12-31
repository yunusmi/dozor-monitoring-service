// The declared rights of the ops tables (T-023). The integration tests compare them with pg_catalog: a difference in either direction is red.
import type { AreaAccess, Columns, Grants, PolicyAccess, TableAccess } from '../../client/area.ts';

const ORG = 'app.org_id';
const USER = 'app.user_id';
const all = (...settings: string[]): PolicyAccess => ({ command: 'ALL', settings });
const read = (...settings: string[]): PolicyAccess => ({ command: 'SELECT', settings });

const tenant = (app: Grants, system: Grants = {}, extra: TableAccess['policies'] = {}): TableAccess => ({
  policies: { tenant: all(ORG), ...extra },
  app,
  system,
});
/** A row of an account that every company of the person reads. */
const account = (app: Grants): TableAccess => ({ policies: { self: all(USER), member_read: read(ORG) }, app, system: {} });
const si = (inserted: Columns): Grants => ({ select: 'all', insert: inserted });
const siu = (inserted: Columns, updated: readonly string[]): Grants => ({ select: 'all', insert: inserted, update: updated });
const siud = (inserted: Columns, updated: readonly string[]): Grants => ({ ...siu(inserted, updated), delete: true });
const sid = (inserted: Columns): Grants => ({ ...si(inserted), delete: true });

const INCIDENT_PATCH = [
  'status',
  'acked_at',
  'acked_by',
  'resolved_at',
  'escalated',
  'escalation_level',
  'escalate_at',
  'escalation_waits',
  'last_notified_at',
  'last_step_at',
  'last_alert_at',
  'severity',
  'maintenance',
  'grouped_into',
  'closed_round_at',
  'policy_id',
  'escalation_plan_base',
  'ai_summary',
];
const INCIDENT_CREATED = [
  'org_id',
  'id',
  'number',
  'kind',
  'env_id',
  'root_check_id',
  'root_service_id',
  'agent_id',
  'title',
  'started_at',
  'opened_round_at',
  'escalation_policy_snapshot',
];
const RESULT = 'a Timescale hypertable without RLS (Q-49 a): nobody but the owner has a right on it, dozor_app reads and writes the views by app.org_id';

/** The views by app.org_id over the results and their aggregates, all from one template (migration 0002-01). */
export const RESULT_VIEWS = {
  check_results_of_org: 'check_results',
  check_results_1m_of_org: 'check_results_1m',
  check_results_1h_of_org: 'check_results_1h',
  uptime_daily_of_org: 'uptime_daily',
} as const;

export const access: AreaAccess = {
  tables: {
    // ---- results and rounds ----
    check_due: tenant(siu(['org_id', 'check_id', 'due_at'], ['due_at']), { select: 'all', insert: ['org_id', 'check_id', 'due_at'], update: ['due_at'] }),
    // The deadline sweep (dozor_system) reads the keys of undecided rounds of all companies, never what was expected.
    check_rounds: tenant(siud(['org_id', 'check_id', 'env_id', 'at', 'deadline_at', 'expected', 'verdict', 'invalid'], ['verdict', 'invalid']), {
      select: ['org_id', 'check_id', 'env_id', 'at', 'deadline_at', 'verdict'],
    }),
    round_cursors: tenant(siud(['org_id', 'check_id', 'env_id', 'last_round_at'], ['last_round_at'])),
    heartbeat_runs: tenant(sid(['org_id', 'id', 'check_id', 'event'])),
    check_results: { policies: {}, app: {}, system: {} },
    // ---- on-call ----
    schedules: tenant(
      siud(
        ['org_id', 'id', 'name', 'team', 'timezone', 'handoff_dow', 'handoff_time', 'anchor_date', 'same_person_both_layers'],
        ['name', 'team', 'timezone', 'handoff_dow', 'handoff_time', 'anchor_date', 'same_person_both_layers'],
      ),
    ),
    schedule_layers: tenant(
      siud(
        ['org_id', 'id', 'schedule_id', 'kind', 'rotation_days', 'members', 'offset_days', 'restrictions'],
        ['kind', 'rotation_days', 'members', 'offset_days', 'restrictions'],
      ),
    ),
    oncall_vacations: tenant(siud(['org_id', 'id', 'user_id', 'starts_at', 'ends_at'], ['user_id', 'starts_at', 'ends_at'])),
    schedule_overrides: tenant(sid(['org_id', 'id', 'schedule_id', 'kind', 'user_id', 'starts_at', 'ends_at', 'created_by', 'swap_id'])),
    swap_requests: tenant(
      siud(['org_id', 'id', 'schedule_id', 'from_user_id', 'to_user_id', 'starts_at', 'ends_at'], ['status', 'decided_at']),
    ),
    escalation_policies: tenant(
      siud(['org_id', 'id', 'name', 'repeat_times', 'repeat_pause_min', 'version'], ['name', 'repeat_times', 'repeat_pause_min', 'version']),
    ),
    policy_steps: tenant(siud(['org_id', 'id', 'policy_id', 'position', 'delay_min', 'targets'], ['position', 'delay_min', 'targets'])),
    policy_bindings: tenant(sid(['org_id', 'id', 'policy_id', 'service_id', 'check_kind', 'severity'])),
    // ---- incidents ----
    incidents: tenant(siu([...INCIDENT_CREATED, ...INCIDENT_PATCH], INCIDENT_PATCH), { select: ['org_id', 'id', 'status', 'escalate_at'] }),
    incident_alerts: tenant(
      siud(['org_id', 'incident_id', 'check_id', 'first_at', 'last_at', 'count', 'wake'], ['last_at', 'count', 'wake']),
    ),
    // T-196 (0004-21): `at` too, the engine writes its own clock; a writer that leaves it out gets the time of the database (the default).
    incident_events: tenant(si(['org_id', 'id', 'incident_id', 'type', 'actor_id', 'data', 'at'])),
    postmortems: tenant(siu(['org_id', 'id', 'incident_id', 'status', 'body', 'tasks'], ['status', 'body', 'tasks'])),
    maintenance_windows: tenant(
      siud(
        ['org_id', 'id', 'title', 'starts_at', 'ends_at', 'service_ids', 'message', 'suppress_alerts', 'repeat'],
        ['title', 'starts_at', 'ends_at', 'service_ids', 'message', 'suppress_alerts', 'repeat'],
      ),
    ),
    ack_tokens: tenant(
      siud(['org_id', 'id', 'incident_id', 'user_id', 'token_hash', 'actions', 'expires_at'], ['used_at']),
      {},
      { lookup_hash: read('app.lookup_hash') },
    ),
    // ---- notifications ----
    notification_channels: tenant(siud(['org_id', 'id', 'type', 'name', 'config', 'enabled'], ['name', 'config', 'enabled'])),
    routes: tenant({ select: 'all', insert: 'all', delete: true }),
    message_templates: tenant(siud(['org_id', 'event', 'channel', 'body'], ['body'])),
    // T-371: while the caller holds a claim of a Telegram id (telegram_claims), it reads and deletes the telegram rows of exactly that id
    // of any account.
    user_contacts: {
      ...account(siud(['user_id', 'id', 'type', 'value', 'verified_at'], ['value', 'verified_at'])),
      policies: { self: all(USER), member_read: read(ORG), claim_read: read(USER), claim_delete: { command: 'DELETE', settings: [USER] } },
    },
    // Written and deleted again inside the transaction of a Telegram /start (T-371, the pattern of device_claims); never changed, so no
    // UPDATE. Its key, the Telegram id, spans accounts on purpose: two links of one Telegram account by different accounts wait.
    telegram_claims: { policies: { self: all(USER) }, app: { select: 'all', insert: ['user_id', 'telegram_id'], delete: true }, system: {} },
    // T-314: while the caller holds a claim of a token (device_claims), it reads and deletes the rows of exactly that token of any account.
    devices: {
      ...account(siud(['user_id', 'id', 'platform', 'push_token', 'critical_allowed', 'last_seen_at'], ['push_token', 'critical_allowed', 'last_seen_at'])),
      policies: { self: all(USER), member_read: read(ORG), claim_read: read(USER), claim_delete: { command: 'DELETE', settings: [USER] } },
    },
    // Written and deleted again inside the transaction of POST /me/devices; never changed, so no UPDATE. Its key, the SHA-256 of a token,
    // spans accounts on purpose: two registrations of one token by different accounts wait for each other (an account table, so not in
    // globalUnique, which lists the indexes of tenant tables).
    device_claims: { policies: { self: all(USER) }, app: { select: 'all', insert: ['user_id', 'token_hash'], delete: true }, system: {} },
    user_rules: tenant(
      siud(['org_id', 'user_id', 'severity', 'steps', 'quiet_hours', 'only_on_shift'], ['steps', 'quiet_hours', 'only_on_shift']),
    ),
    outbox: tenant(
      si(['org_id', 'kind', 'payload', 'max_attempts', 'due_at']),
      {
        select: 'all',
        update: ['status', 'attempts', 'next_retry_at', 'last_attempt_at', 'retry_delay_ms'],
        // T-310: the relay deletes a realtime row once it is published; trigger outbox_delete_realtime_only refuses any other kind.
        delete: true,
      },
      // T-425 (migration 0004-22): the account scope of a Telegram /start writes telegram_moved_email rows under a company of the caller,
      // for an account that holds a contact of a Telegram id the caller holds the claim of.
      { claim_moved_mail: { command: 'INSERT', settings: [ORG, USER] } },
    ),
    // ---- status pages, SLO, deploys ----
    status_pages: tenant(
      siud(
        ['org_id', 'id', 'name', 'slug', 'custom_domain', 'domain_verified_at', 'options'],
        ['name', 'slug', 'custom_domain', 'domain_verified_at', 'options'],
      ),
      {},
      { lookup_public: read('app.lookup_public') },
    ),
    status_components: tenant(siud(['org_id', 'id', 'page_id', 'name', 'position', 'service_ids'], ['name', 'position', 'service_ids'])),
    status_updates: tenant(si(['org_id', 'id', 'page_id', 'incident_id', 'state', 'message'])),
    subscribers: tenant(
      siud(
        ['org_id', 'id', 'page_id', 'type', 'value', 'component_ids', 'confirmed_at'],
        // T-270 (0004-12): the hash of the confirmation link, written by the API.
        ['component_ids', 'confirmed_at', 'unsubscribed_at', 'confirm_hash', 'confirm_issued_at'],
      ),
    ),
    // T-270 (0004-12): the hashes of the unsubscribe links, written by the API and the worker before a mail; the newest 8 are kept.
    unsubscribe_links: tenant(sid(['org_id', 'subscriber_id', 'link_hash'])),
    slos: tenant(siud(['org_id', 'id', 'name', 'service_ids', 'sli', 'target', 'window_days'], ['name', 'service_ids', 'sli', 'target', 'window_days'])),
    // T-329 (migration 0004-19): the janitor deletes the deploys of an environment archived more than 30 days ago (Q-65); trigger
    // deploys_delete_archived_only refuses dozor_app any other deploy (the API never deletes one; cascades run as the owner).
    deploys: tenant(sid(['org_id', 'id', 'env_id', 'service_id', 'version', 'deployed_by', 'source'])),
    // ---- alert rules, digest, snoozes, once-only sends (T-310) ----
    alert_rules: tenant(siu(['org_id', 'defaults'], ['defaults'])),
    alert_rule_overrides: tenant(siud(['org_id', 'env_id', 'rules'], ['rules'])),
    digest_settings: tenant(
      siu(
        ['org_id', 'enabled', 'send_time', 'timezone', 'sections', 'enabled_at'],
        ['enabled', 'send_time', 'timezone', 'sections', 'enabled_at'],
      ),
    ),
    incident_snoozes: tenant(siud(['org_id', 'incident_id', 'user_id', 'until'], ['until'])),
    scheduled_sends: tenant(sid(['org_id', 'kind', 'key'])),
    // ---- agents (T-252) ----
    // The gateway replaces an agent's list: DELETE and INSERT, never UPDATE.
    agent_discoveries: tenant(sid(['org_id', 'agent_id', 'kind', 'host', 'port', 'seen_at'])),
    // ---- Telegram (T-300) ----
    // The X8 banner: the worker's Telegram sender marks a chat that refuses (upsert) and deletes the row when it takes a message again.
    telegram_chat_problems: tenant(siud(['org_id', 'channel_id', 'problem', 'since', 'last_seen_at'], ['problem', 'since', 'last_seen_at'])),
    // ---- on-call load (T-380) ----
    // The notifier's fan-out records who was paged (INSERT ... ON CONFLICT DO NOTHING), the analytics read it; never changed or deleted.
    incident_pages: tenant(si(['org_id', 'message_id', 'user_id', 'incident_id', 'at'])),
  },
  withoutRls: { check_results: RESULT },
  views: {
    check_results_of_org: { app: { select: 'all', insert: 'all' }, system: {} },
    check_results_1m_of_org: { app: { select: 'all' }, system: {} },
    check_results_1h_of_org: { app: { select: 'all' }, system: {} },
    uptime_daily_of_org: { app: { select: 'all' }, system: {} },
    // The continuous aggregates themselves: views of Timescale over its materialization tables, nobody but the owner reads them.
    check_results_1m: { app: {}, system: {} },
    check_results_1h: { app: {}, system: {} },
    uptime_daily: { app: {}, system: {} },
  },
  sequences: { outbox_id_seq: { app: ['USAGE'], system: [] } },
  notSecret: {
    'devices.push_token': 'the address of a device at Apple or Google, useless without the keys of the push service; never sent back by the API',
  },
  globalUnique: {
    ack_tokens_token_hash_key: 'hash of a random 256-bit token',
    status_pages_slug_key: 'public address of a status page',
    status_pages_custom_domain_key: 'a verified domain belongs to one page; an unverified claim blocks nobody',
  },
  functions: [
    'public.check_round_verdict_once()',
    'public.check_layer_members()',
    'public.check_service_ids()',
    'public.check_subscriber_components()',
    'public.reset_domain_verification()',
    'public.outbox_delete_realtime_only()',
    'public.check_agent_discoveries_bound()',
    // T-329 (migration 0004-19); its source is recorded in core/recorded.ts with the other functions of that migration.
    'public.deploys_delete_archived_only()',
  ],
  // Chunks, compressed chunks, materialization tables and the partial and direct views of the aggregates. No grant at all is declared
  // there: any grant in this schema is red.
  otherSchemas: ['_timescaledb_internal'],
  otherGrants: [],
};
