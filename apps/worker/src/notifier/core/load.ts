// Rows the fan-out and the senders read, in the scope of one company (dozor_app, app.org_id set). Rows are turned into the shapes of
// core without trusting them: core validates what it reads and reports, nothing here throws for a bad value.
import { NOTIFY_EVENTS, type RouteRow, type RuleSeverity, type RuleStep, type UserRule } from '@dozor/core/notify';
import { type Layer, MAX_ADMINS, type Override, type Restriction, type Schedule } from '@dozor/core/oncall';
import type { ChannelRow, ContactRow, Person } from './audience.ts';
import type { Query } from './rows.ts';

const ms = (value: unknown): number | null => (value instanceof Date && Number.isFinite(value.getTime()) ? value.getTime() : null);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value);

export interface IncidentRow {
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
            i.escalation_plan_base, i.escalation_level, e.name AS env_name, s.name AS service_name
       FROM incidents i
       JOIN environments e ON e.org_id = i.org_id AND e.id = i.env_id
       LEFT JOIN services s ON s.org_id = i.org_id AND s.id = i.root_service_id
      WHERE i.org_id = $1 AND i.id = $2`,
    [orgId, incidentId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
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
  };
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

/** Members with their rules of this company and their contacts. A member that is gone is simply missing from the map. */
export async function loadPeople(query: Query, orgId: string, userIds: readonly string[]): Promise<Map<string, Person>> {
  const ids = [...new Set(userIds)];
  const people = new Map<string, Person>();
  if (ids.length === 0) return people;
  const users = await query(
    `SELECT u.id, u.timezone FROM users u JOIN memberships m ON m.user_id = u.id AND m.org_id = $1 WHERE u.id = ANY ($2::uuid[])`,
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
    });
  }
  return people;
}

function restrictions(value: unknown): Restriction[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((item): Restriction[] =>
    isRecord(item) && item['type'] === 'critical_only' && typeof item['from'] === 'string' && typeof item['to'] === 'string'
      ? [{ type: 'critical_only', from: item['from'], to: item['to'] }]
      : [],
  );
}

/** Every schedule of the company with its layers and the overrides around `atMs`, as core/oncall Schedule (vacations: none stored). */
export async function loadSchedules(query: Query, orgId: string, atMs: number): Promise<Record<string, Schedule>> {
  const at = new Date(atMs);
  const schedules = await query(
    `SELECT id, timezone, handoff_dow, handoff_time::text AS handoff_time, anchor_date::text AS anchor_date, same_person_both_layers
       FROM schedules WHERE org_id = $1`,
    [orgId],
  );
  const layers = await query('SELECT schedule_id, kind, rotation_days, members, offset_days, restrictions FROM schedule_layers WHERE org_id = $1', [orgId]);
  const overrides = await query(
    `SELECT id, schedule_id, kind, user_id, starts_at, ends_at, created_by, created_at FROM schedule_overrides
      WHERE org_id = $1 AND starts_at <= $2 AND ends_at > $2`,
    [orgId, at],
  );
  const out: Record<string, Schedule> = {};
  for (const row of schedules) {
    const id = str(row['id']);
    const own = (other: Readonly<Record<string, unknown>>): boolean => other['schedule_id'] === id;
    out[id] = {
      id,
      timezone: str(row['timezone']),
      handoffDow: Number(row['handoff_dow']),
      handoffTime: str(row['handoff_time']),
      anchorDate: str(row['anchor_date']),
      rules: { samePersonBothLayers: row['same_person_both_layers'] === true ? 'allow' : 'forbid' },
      layers: layers.filter(own).map((layer): Layer => {
        const restricted = restrictions(layer['restrictions']);
        return {
          kind: layer['kind'] === 'secondary' ? 'secondary' : 'primary',
          rotationDays: Number(layer['rotation_days']),
          members: Array.isArray(layer['members']) ? layer['members'].map(str) : [],
          offsetDays: Number(layer['offset_days']),
          ...(restricted === undefined ? {} : { restrictions: restricted }),
        };
      }),
      overrides: overrides.filter(own).map((o): Override => ({
        id: str(o['id']),
        kind: o['kind'] === 'swap' ? 'swap' : 'manual',
        createdAt: ms(o['created_at']) ?? Number.NaN,
        userId: str(o['user_id']),
        startsAt: ms(o['starts_at']) ?? Number.NaN,
        endsAt: ms(o['ends_at']) ?? Number.NaN,
        ...(typeof o['created_by'] === 'string' ? { createdBy: o['created_by'] } : {}),
      })),
      vacations: [],
    };
  }
  return out;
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
