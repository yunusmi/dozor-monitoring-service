// Rows the fan-out and the senders read, in the scope of one company (dozor_app, app.org_id set). Rows are turned into the shapes of
// core without trusting them: core validates what it reads and reports, nothing here throws for a bad value.
import { NOTIFY_EVENTS, type RouteRow, type RuleSeverity, type RuleStep, type UserRule } from '@dozor/core/notify';
import { MAX_ADMINS, type Schedule } from '@dozor/core/oncall';
import { isUuid } from '@dozor/database/client';
import { toCoreSchedule, VACATIONS_READ_LIMIT } from '../../escalation/schedules.ts';
import type { ChannelRow, ContactRow, Person } from './audience.ts';
import type { Query } from './rows.ts';

const ms = (value: unknown): number | null => (value instanceof Date && Number.isFinite(value.getTime()) ? value.getTime() : null);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * T-431: the length of the window (seconds) in which the last failure of an incident is looked for. The failure of the round that
 * opened the incident lies just before started_at (the round is decided after its results); one interval of a check is at most
 * 86 400 s (checks_interval_check), so a day holds it. The window also bounds the rows a read sorts: the results view of the company is
 * a security_barrier view, through which PostgreSQL never scans the hypertable in time order, so every failure in the window is read
 * and sorted (T-431 review, EXPLAIN). A product parameter (accepted for T-431).
 */
export const LAST_FAILURE_LOOKBACK_S = 86_400;

/**
 * T-431: the columns and joins of the last failure of an incident's check, for {{check.error}}, read with the incident in one statement
 * (the incident is `i`). The last failure is the newest result with outcome `fail` of i.root_check_id in i.env_id, from any location,
 * with end = coalesce(i.resolved_at, now()) and greatest(i.started_at, end) - LAST_FAILURE_LOOKBACK_S <= time <= end (end is never before
 * the start, so this is end - LAST_FAILURE_LOOKBACK_S; greatest keeps the bound for a row that says otherwise), so a read never covers
 * more than one window of rows however long the incident is open:
 *  - a recovery message names the last failure before the resolution, a page of an open incident the newest one so far;
 *  - an incident open (or resolved) longer than the window whose check has not failed within the last window before its end has an
 *    empty {{check.error}}, even when older failures of it are stored.
 * `no_data` never alerts and is never the error of an incident. Two failures at one instant: either (one sort key). None (an incident
 * without a check, results past the retention or outside the window): check_error is null. The kind of the check gives the words of a
 * denial (checks/result.ts personErrorText); a deleted check has none. Read through the results view of the company
 * (check_results_of_org) by its index (org_id, check_id, env_id, time DESC); every join names the company of the incident.
 */
export const LAST_FAILURE_COLUMNS = 'lf.error AS check_error, ck.kind AS check_kind';
// The bounds are computed in a subquery of their own (OFFSET 0 keeps it from being folded back): inside the security_barrier view a
// condition with coalesce or greatest is held above the view and filters every row of the incident's whole time, while a bound that
// is a plain value goes into the index condition and the chunk exclusion (EXPLAIN on the dev stand, T-431 review).
export const LAST_FAILURE_JOINS = `CROSS JOIN LATERAL (
         SELECT greatest(i.started_at, coalesce(i.resolved_at, now())) - make_interval(secs => ${String(LAST_FAILURE_LOOKBACK_S)}) AS from_at,
                coalesce(i.resolved_at, now()) AS to_at
         OFFSET 0
       ) lw
       LEFT JOIN LATERAL (
         SELECT r.error FROM check_results_of_org r
          WHERE r.org_id = i.org_id AND r.check_id = i.root_check_id AND r.env_id = i.env_id AND r.outcome = 'fail'
            AND r.time >= lw.from_at AND r.time <= lw.to_at
          ORDER BY r.time DESC LIMIT 1
       ) lf ON true
       LEFT JOIN checks ck ON ck.org_id = i.org_id AND ck.id = i.root_check_id`;

/** The last failure as the texts need it: the stored error and the kind of the check, null when missing or not text. */
export interface LastFailure {
  readonly checkError: string | null;
  readonly checkKind: string | null;
}

export function lastFailureOf(row: Readonly<Record<string, unknown>>): LastFailure {
  const error = row['check_error'];
  const kind = row['check_kind'];
  return { checkError: typeof error === 'string' ? error : null, checkKind: typeof kind === 'string' ? kind : null };
}

/**
 * T-557: what the incident email says besides the incident itself: when it was resolved, who took it (users.name of acked_by while a
 * member), the service of the incident it was grouped into (the failure it depends on: "Похоже, из-за …", only when the engine grouped
 * it) and how many incidents were grouped into it. Read with the incident in one statement.
 */
export interface IncidentMailRow {
  readonly resolvedAtMs: number | null;
  readonly ackedByName: string | null;
  readonly causeName: string | null;
  readonly groupedCount: number;
}

export interface IncidentRow extends LastFailure, IncidentMailRow {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly status: string;
  readonly severity: 'warning' | 'critical';
  readonly envId: string;
  readonly envName: string;
  readonly serviceName: string | null;
  readonly startedAtMs: number | null;
  readonly snapshot: unknown;
  readonly planBase: number;
  readonly escalationLevel: number;
}

export async function loadIncident(query: Query, orgId: string, incidentId: string): Promise<IncidentRow | null> {
  const rows = await query(
    `SELECT i.id, i.number, i.title, i.status, i.severity, i.env_id, i.started_at, i.escalation_policy_snapshot,
            i.escalation_plan_base, i.escalation_level, e.name AS env_name, s.name AS service_name, ${LAST_FAILURE_COLUMNS},
            i.resolved_at, au.name AS acked_by_name, coalesce(gs.name, gi.title) AS cause_name,
            (SELECT count(*) FROM incidents c WHERE c.org_id = i.org_id AND c.grouped_into = i.id) AS grouped_count
       FROM incidents i
       JOIN environments e ON e.org_id = i.org_id AND e.id = i.env_id
       LEFT JOIN services s ON s.org_id = i.org_id AND s.id = i.root_service_id
       LEFT JOIN memberships am ON am.org_id = i.org_id AND am.user_id = i.acked_by
       LEFT JOIN users au ON au.id = am.user_id
       LEFT JOIN incidents gi ON gi.org_id = i.org_id AND gi.id = i.grouped_into
       LEFT JOIN services gs ON gs.org_id = gi.org_id AND gs.id = gi.root_service_id
       ${LAST_FAILURE_JOINS}
      WHERE i.org_id = $1 AND i.id = $2`,
    [orgId, incidentId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    ...lastFailureOf(row),
    id: str(row['id']),
    number: Number(row['number']),
    title: str(row['title']),
    status: str(row['status']),
    severity: row['severity'] === 'critical' ? 'critical' : 'warning',
    envId: str(row['env_id']),
    envName: str(row['env_name']),
    serviceName: typeof row['service_name'] === 'string' ? row['service_name'] : null,
    startedAtMs: ms(row['started_at']),
    snapshot: row['escalation_policy_snapshot'],
    planBase: Number(row['escalation_plan_base']),
    escalationLevel: Number(row['escalation_level']),
    resolvedAtMs: ms(row['resolved_at']),
    ackedByName: typeof row['acked_by_name'] === 'string' ? row['acked_by_name'] : null,
    causeName: typeof row['cause_name'] === 'string' ? row['cause_name'] : null,
    groupedCount: groupedCount(row['grouped_count']),
  };
}

/** count(*) comes as a bigint string from pg; anything that is not a small non-negative integer is 0. */
function groupedCount(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : Number.NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** T-557: the language and the zone of a member, for the texts of a mail; null values when the member or a value is missing. */
export async function loadRecipient(query: Query, orgId: string, userId: string): Promise<{ locale: string | null; timeZone: string | null }> {
  const rows = await query('SELECT u.locale, u.timezone FROM users u JOIN memberships m ON m.user_id = u.id AND m.org_id = $1 WHERE u.id = $2', [orgId, userId]);
  const locale = rows[0]?.['locale'];
  const timeZone = rows[0]?.['timezone'];
  return { locale: typeof locale === 'string' ? locale : null, timeZone: typeof timeZone === 'string' ? timeZone : null };
}

export async function loadChannels(query: Query, orgId: string): Promise<ChannelRow[]> {
  const rows = await query('SELECT id, type, enabled, config FROM notification_channels WHERE org_id = $1 ORDER BY id', [orgId]);
  return rows.map((row) => ({ id: str(row['id']), type: str(row['type']), enabled: row['enabled'] === true, config: row['config'] }));
}

/** Routes of the matrix; a row of an event core does not know is left out (the CHECK of the column rules it out). */
export async function loadRoutes(query: Query, orgId: string): Promise<RouteRow[]> {
  const rows = await query('SELECT event, channel_id FROM routes WHERE org_id = $1', [orgId]);
  return rows.flatMap((row): RouteRow[] => {
    const event = NOTIFY_EVENTS.find((known) => known === row['event']);
    return event === undefined ? [] : [{ event, channelId: str(row['channel_id']) }];
  });
}

/**
 * Owners and admins who may see the environment (the same rule as the engine's admins copy (Q-40) and the same cap as the escalation resolver (T-051):
 * core MAX_ADMINS, owners first). The schema has no inactive or deleted state of a user or a membership (a removed member loses the
 * membership row; users has only email_verified_at, which is no state of the account), so there is nothing more to skip here.
 */
export async function loadAdmins(query: Query, orgId: string, envId: string): Promise<string[]> {
  const rows = await query(
    `SELECT user_id FROM memberships
      WHERE org_id = $1 AND role IN ('owner', 'admin') AND (scope_kind = 'all' OR $2::uuid = ANY (env_scope))
      ORDER BY role = 'owner' DESC, user_id LIMIT $3`,
    [orgId, envId, MAX_ADMINS],
  );
  return rows.map((row) => str(row['user_id']));
}

/**
 * Steps of a stored rule: contracts NotificationStep is {channel, delay_s}; core reads {channel, delayS}. A step of another shape is
 * left out (the API validates on save, T-061); a delay that is not a number goes to core, which reports it.
 */
function ruleSteps(value: unknown): RuleStep[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((step: unknown): RuleStep[] => {
    if (!isRecord(step)) return [];
    const channel = step['channel'];
    const delay = step['delay_s'] ?? step['delayS'];
    if (channel !== 'push' && channel !== 'telegram' && channel !== 'email') return [];
    return [{ channel, delayS: typeof delay === 'number' ? delay : Number.NaN }];
  });
}

function quietHours(value: unknown): UserRule['quietHours'] {
  if (!isRecord(value)) return null;
  return { from: str(value['from']), to: str(value['to']) };
}

/**
 * The M5 Recovery switch as stored (T-416): a boolean, or null without a row (never chose). Any other value is read as "never chose",
 * so the policy decides; the column is boolean, so this is no reading of the data, only no guess at it.
 */
const recoverySwitch = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);

/**
 * Members with their rules of this company, their M5 Recovery switch (user_notification_settings, T-416) and their contacts. A member
 * that is gone is simply missing from the map.
 */
export async function loadPeople(query: Query, orgId: string, userIds: readonly string[]): Promise<Map<string, Person>> {
  const ids = [...new Set(userIds)];
  const people = new Map<string, Person>();
  if (ids.length === 0) return people;
  const users = await query(
    `SELECT u.id, u.timezone, s.notify_recovery FROM users u JOIN memberships m ON m.user_id = u.id AND m.org_id = $1
       LEFT JOIN user_notification_settings s ON s.org_id = m.org_id AND s.user_id = m.user_id
      WHERE u.id = ANY ($2::uuid[])`,
    [orgId, ids],
  );
  const rules = await query(
    'SELECT user_id, severity, steps, quiet_hours, only_on_shift FROM user_rules WHERE org_id = $1 AND user_id = ANY ($2::uuid[])',
    [orgId, ids],
  );
  const contacts = await query('SELECT user_id, id, type, value, verified_at FROM user_contacts WHERE user_id = ANY ($1::uuid[]) ORDER BY id', [ids]);
  for (const user of users) {
    const userId = str(user['id']);
    const own = (row: Readonly<Record<string, unknown>>): boolean => row['user_id'] === userId;
    const severity = (value: unknown): RuleSeverity => (value === 'critical' ? 'critical' : 'warning');
    people.set(userId, {
      userId,
      timeZone: str(user['timezone']),
      rules: rules.filter(own).map((row) => ({
        severity: severity(row['severity']),
        steps: ruleSteps(row['steps']),
        quietHours: quietHours(row['quiet_hours']),
        onlyOnShift: row['only_on_shift'] === true,
      })),
      contacts: contacts.filter(own).map((row): ContactRow => ({
        id: str(row['id']),
        type: str(row['type']),
        value: str(row['value']),
        verifiedAtMs: ms(row['verified_at']),
      })),
      recovery: recoverySwitch(user['notify_recovery']),
    });
  }
  return people;
}

/** The user ids among `userIds` that are members of the company now (the statement of the escalation resolver). Not a uuid: no member. */
export async function membersAmong(query: Query, orgId: string, userIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(userIds.filter(isUuid))];
  if (ids.length === 0) return new Set();
  const rows = await query('SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = ANY ($2::uuid[])', [orgId, ids]);
  return new Set(rows.map((row) => str(row['user_id'])));
}

export interface LoadedSchedules {
  /** The schedules core can use, by id. A schedule that cannot be read is missing (its targets page the admins, as in the escalation). */
  readonly schedules: Record<string, Schedule>;
  /** Codes to be logged (never values): `notifier.schedule_unreadable`, `notifier.schedule_problems` (a part left out). */
  readonly problems: readonly string[];
}

/**
 * Every schedule of the company with its layers and the overrides around `atMs`, as core/oncall reads them: converted by the escalation's
 * toCoreSchedule, so the notifier, the escalation, the timeline and GET /me/shift share one definition of who is on call. A layer member
 * who left the company is on vacation over [at - 1 day, at + 1 day]: core skips them and the next member covers (Q-40, T-335).
 */
export async function loadSchedules(query: Query, orgId: string, atMs: number): Promise<LoadedSchedules> {
  const heads = await query(
    `SELECT id, timezone, handoff_dow, handoff_time::text AS handoff_time, anchor_date::text AS anchor_date, same_person_both_layers
       FROM schedules WHERE org_id = $1`,
    [orgId],
  );
  if (heads.length === 0) return { schedules: {}, problems: [] };
  const layers = await query(
    'SELECT schedule_id, kind, rotation_days, members, offset_days, restrictions FROM schedule_layers WHERE org_id = $1 ORDER BY schedule_id, kind, id',
    [orgId],
  );
  const vacations = await query(
    'SELECT user_id, starts_at, ends_at FROM oncall_vacations WHERE org_id = $1 AND ends_at > $2 AND starts_at <= $2 ORDER BY starts_at, id LIMIT $3',
    [orgId, new Date(atMs), VACATIONS_READ_LIMIT],
  );
  const overrides = await query(
    `SELECT id, schedule_id, kind, user_id, starts_at, ends_at, created_by, created_at FROM schedule_overrides
      WHERE org_id = $1 AND starts_at <= $2 AND ends_at > $2`,
    [orgId, new Date(atMs)],
  );
  const listed = layers.flatMap((row) => (Array.isArray(row['members']) ? row['members'].filter((m): m is string => typeof m === 'string') : []));
  const members = await membersAmong(query, orgId, listed);
  const schedules: Record<string, Schedule> = {};
  const problems = new Set<string>();
  for (const head of heads) {
    const id = str(head['id']);
    const own = (row: Readonly<Record<string, unknown>>): boolean => row['schedule_id'] === id;
    const converted = toCoreSchedule({ schedule: head, vacations, layers: layers.filter(own), overrides: overrides.filter(own) }, members, atMs);
    if (converted.problems.length > 0) problems.add('notifier.schedule_problems');
    if (converted.schedule === null) problems.add('notifier.schedule_unreadable');
    else schedules[id] = converted.schedule;
  }
  return { schedules, problems: [...problems] };
}

/** The template body of an event and channel, or null. */
export async function loadTemplate(query: Query, orgId: string, event: string, channel: string): Promise<string | null> {
  const rows = await query('SELECT body FROM message_templates WHERE org_id = $1 AND event = $2 AND channel = $3', [orgId, event, channel]);
  const body = rows[0]?.['body'];
  return typeof body === 'string' ? body : null;
}

/** users.locale of a member of the company as stored ('ru' | 'en'); null when the member or the value is missing. The texts treat anything but 'en' as Russian. */
export async function loadUserLocale(query: Query, orgId: string, userId: string): Promise<string | null> {
  const rows = await query('SELECT u.locale FROM users u JOIN memberships m ON m.user_id = u.id AND m.org_id = $1 WHERE u.id = $2', [orgId, userId]);
  const locale = rows[0]?.['locale'];
  return typeof locale === 'string' ? locale : null;
}

/** A contact of a member of this company, as it is now. */
export async function loadContact(query: Query, userId: string, contactId: string): Promise<ContactRow | null> {
  const rows = await query('SELECT id, type, value, verified_at FROM user_contacts WHERE user_id = $1 AND id = $2', [userId, contactId]);
  const row = rows[0];
  if (row === undefined) return null;
  return { id: str(row['id']), type: str(row['type']), value: str(row['value']), verifiedAtMs: ms(row['verified_at']) };
}

export async function loadChannel(query: Query, orgId: string, channelId: string): Promise<ChannelRow | null> {
  const rows = await query('SELECT id, type, enabled, config FROM notification_channels WHERE org_id = $1 AND id = $2', [orgId, channelId]);
  const row = rows[0];
  return row === undefined ? null : { id: str(row['id']), type: str(row['type']), enabled: row['enabled'] === true, config: row['config'] };
}

/** Names of the place of a round (check service and environment) for a round_invalid page. */
export async function loadRoundPlace(query: Query, orgId: string, checkId: string, envId: string): Promise<{ serviceName: string | null; envName: string | null }> {
  const rows = await query(
    `SELECT s.name AS service_name, e.name AS env_name FROM environments e
       LEFT JOIN checks c ON c.org_id = e.org_id AND c.id = $2
       LEFT JOIN services s ON s.org_id = c.org_id AND s.id = c.service_id
      WHERE e.org_id = $1 AND e.id = $3`,
    [orgId, checkId, envId],
  );
  const row = rows[0];
  return {
    serviceName: typeof row?.['service_name'] === 'string' ? row['service_name'] : null,
    envName: typeof row?.['env_name'] === 'string' ? row['env_name'] : null,
  };
}
