// Reading and writing the notification tables of T-022 (notification_channels, routes, message_templates, user_rules), the personal
// switches of T-416 (user_notification_settings) and the secrets
// a channel names. The notification tables have no model in ApiModels, so these are raw statements in the scope of the request
// (sql-guard of @dozor/database); secrets and environments go through their models. Every statement runs in the transaction of the
// request with app.org_id and says `org_id = $1` again although RLS filters as well.
//
// Locks: every writer of a company-wide document (routes, a template, the rules of a member, a new channel and the count before it)
// first takes FOR NO KEY UPDATE on the company row (as oncall and agents do): writers are serialised, and the KEY SHARE the request's
// own foreign-key inserts take on that row does not conflict with it. A channel change locks the channel row FOR NO KEY UPDATE.
// Never FOR UPDATE (backend.md).
import type { Keyring } from '@dozor/crypto/keyring';
import type { Secret as Hidden } from '@dozor/crypto/redact';
import type { TenantScope } from '@dozor/database/client';
import type { ApiModels, Logger } from '../../app/index.ts';
import { readValues } from '../secrets/store.ts';

export type Tenant = TenantScope<ApiModels>;
type Row = Readonly<Record<string, unknown>>;
export type Lock = 'none' | 'no_key_update';

export class StoredDataError extends Error {
  override readonly name = 'StoredDataError';
}

export interface ChannelRecord {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  /** jsonb as stored: the config of the contract for its type (secrets as references only). */
  readonly config: unknown;
  readonly enabled: boolean;
  readonly createdAt: Date;
}

export interface ChannelWrite {
  readonly name: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly enabled: boolean;
}

export interface RouteRecord {
  readonly event: string;
  readonly channelId: string;
}

export interface TemplateRecord {
  readonly body: string;
  readonly updatedAt: Date;
}

export interface UserRuleRecord {
  readonly severity: string;
  /** jsonb as stored: `[{channel, delay_s}]`. */
  readonly steps: unknown;
  /** jsonb as stored: `{from, to, timezone?}` or null. */
  readonly quietHours: unknown;
  readonly onlyOnShift: boolean;
}

export interface UserRuleWrite {
  readonly severity: 'warning' | 'critical';
  readonly steps: readonly { readonly channel: string; readonly delay_s: number }[];
  readonly quietHours: Readonly<Record<string, string>> | null;
  readonly onlyOnShift: boolean;
}

export interface ReferencedSecret {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  /** Places of the stored values; null: the default value of every environment. */
  readonly valueEnvIds: readonly (string | null)[];
}

export interface AlertingStore {
  lockCompany(t: Tenant): Promise<void>;
  countChannels(t: Tenant): Promise<number>;
  listChannels(t: Tenant, limit: number): Promise<ChannelRecord[]>;
  findChannel(t: Tenant, id: string, lock: Lock): Promise<ChannelRecord | null>;
  insertChannel(t: Tenant, id: string, type: string, write: ChannelWrite): Promise<ChannelRecord>;
  updateChannel(t: Tenant, id: string, write: ChannelWrite): Promise<ChannelRecord>;
  channelIdsAmong(t: Tenant, ids: readonly string[]): Promise<Set<string>>;
  listRoutes(t: Tenant): Promise<RouteRecord[]>;
  deleteRoutes(t: Tenant, routes: readonly RouteRecord[]): Promise<void>;
  insertRoutes(t: Tenant, routes: readonly RouteRecord[]): Promise<void>;
  findTemplate(t: Tenant, event: string, channel: string): Promise<TemplateRecord | null>;
  upsertTemplate(t: Tenant, event: string, channel: string, body: string): Promise<TemplateRecord>;
  listUserRules(t: Tenant, userId: string): Promise<UserRuleRecord[]>;
  replaceUserRules(t: Tenant, userId: string, rules: readonly UserRuleWrite[]): Promise<void>;
  /**
   * FOR KEY SHARE on the membership of a person (backend.md): the rows a personal write inserts (user_rules, user_notification_settings)
   * reference it, so a removal that commits meanwhile is seen here, before any insert, and never surfaces as a foreign-key error. False:
   * the person is no member of the company (any more).
   */
  lockMembership(t: Tenant, userId: string): Promise<boolean>;
  /** The stored M5 Recovery switch of a member (user_notification_settings, T-416); null: the member never chose (no row). */
  readRecovery(t: Tenant, userId: string): Promise<boolean | null>;
  /** Stores the switch (insert, or update of the row) and answers the stored value. The caller holds lockMembership. */
  writeRecovery(t: Tenant, userId: string, value: boolean): Promise<boolean>;
  /** The secrets of these names, locked FOR SHARE (a secret PATCH takes NO KEY UPDATE: a rotation waits and then sees the channel). */
  lockSecrets(t: Tenant, names: readonly string[]): Promise<Map<string, ReferencedSecret>>;
  /** Decrypted values of a secret by place; null for a value that cannot be read. */
  readSecretValues(t: Tenant, secretId: string, places: readonly (string | null)[]): Promise<Map<string | null, Hidden<string> | null>>;
}

const str = (value: unknown, what: string): string => {
  if (typeof value !== 'string') throw new StoredDataError(`${what} is not text`);
  return value;
};
const date = (value: unknown, what: string): Date => {
  const d = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null;
  if (d === null || !Number.isFinite(d.getTime())) throw new StoredDataError(`${what} is not a time`);
  return d;
};
/** A boolean column as stored; anything else is a fault of the database, never read as on or off. */
const flagOf = (value: unknown, what: string): boolean => {
  if (typeof value !== 'boolean') throw new StoredDataError(`${what} is not a boolean`);
  return value;
};
const lockClause = (lock: Lock): string => (lock === 'no_key_update' ? ' FOR NO KEY UPDATE' : '');

const CHANNEL_COLUMNS = 'id, type, name, config, enabled, created_at';
function channelOf(row: Row): ChannelRecord {
  return {
    id: str(row['id'], 'channel id'),
    type: str(row['type'], 'channel type'),
    name: str(row['name'], 'channel name'),
    config: row['config'],
    enabled: row['enabled'] === true,
    createdAt: date(row['created_at'], 'channel created_at'),
  };
}

const count = (rows: readonly Row[]): number => Number(rows[0]?.['n'] ?? 0);
const routesJson = (routes: readonly RouteRecord[]): string => JSON.stringify(routes.map((r) => ({ event: r.event, channel_id: r.channelId })));

/** The SQL store; channels are listed in the order of their ids (uuidv7: creation order). */
export function sqlAlertingStore(keyring: Keyring, logger: Logger): AlertingStore {
  return {
    async lockCompany(t) {
      await t.query('SELECT 1 AS locked FROM orgs WHERE id = $1 FOR NO KEY UPDATE', [t.orgId]);
    },
    async countChannels(t) {
      return count(await t.query('SELECT count(*)::text AS n FROM notification_channels WHERE org_id = $1', [t.orgId]));
    },
    async listChannels(t, limit) {
      const rows = await t.query(`SELECT ${CHANNEL_COLUMNS} FROM notification_channels WHERE org_id = $1 ORDER BY id LIMIT $2`, [t.orgId, limit]);
      return rows.map(channelOf);
    },
    async findChannel(t, id, lock) {
      const [row] = await t.query(`SELECT ${CHANNEL_COLUMNS} FROM notification_channels WHERE org_id = $1 AND id = $2${lockClause(lock)}`, [t.orgId, id]);
      return row === undefined ? null : channelOf(row);
    },
    async insertChannel(t, id, type, write) {
      const [row] = await t.query(
        `INSERT INTO notification_channels (org_id, id, type, name, config, enabled) VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING ${CHANNEL_COLUMNS}`,
        [t.orgId, id, type, write.name, JSON.stringify(write.config), write.enabled],
      );
      if (row === undefined) throw new StoredDataError('the new channel was not returned');
      return channelOf(row);
    },
    async updateChannel(t, id, write) {
      const [row] = await t.query(
        `UPDATE notification_channels SET name = $3, config = $4::jsonb, enabled = $5 WHERE org_id = $1 AND id = $2 RETURNING ${CHANNEL_COLUMNS}`,
        [t.orgId, id, write.name, JSON.stringify(write.config), write.enabled],
      );
      if (row === undefined) throw new StoredDataError('the changed channel was not returned');
      return channelOf(row);
    },
    async channelIdsAmong(t, ids) {
      const wanted = [...new Set(ids)];
      if (wanted.length === 0) return new Set();
      const rows = await t.query('SELECT id FROM notification_channels WHERE org_id = $1 AND id = ANY ($2::uuid[])', [t.orgId, wanted]);
      return new Set(rows.map((row) => str(row['id'], 'channel id')));
    },
    async listRoutes(t) {
      const rows = await t.query('SELECT event, channel_id FROM routes WHERE org_id = $1 ORDER BY event, channel_id', [t.orgId]);
      return rows.map((row) => ({ event: str(row['event'], 'route event'), channelId: str(row['channel_id'], 'route channel') }));
    },
    async deleteRoutes(t, routes) {
      if (routes.length === 0) return;
      // One statement for the whole difference; a jsonb list (an alias with a column list is refused by the statement guard).
      await t.query(
        `DELETE FROM routes r USING jsonb_array_elements($2::jsonb) AS d
          WHERE r.org_id = $1 AND r.event = d.value ->> 'event' AND r.channel_id = (d.value ->> 'channel_id')::uuid`,
        [t.orgId, routesJson(routes)],
      );
    },
    async insertRoutes(t, routes) {
      if (routes.length === 0) return;
      await t.query(
        `INSERT INTO routes (org_id, event, channel_id) SELECT $1, d.value ->> 'event', (d.value ->> 'channel_id')::uuid FROM jsonb_array_elements($2::jsonb) AS d`,
        [t.orgId, routesJson(routes)],
      );
    },
    async findTemplate(t, event, channel) {
      const [row] = await t.query('SELECT body, updated_at FROM message_templates WHERE org_id = $1 AND event = $2 AND channel = $3', [t.orgId, event, channel]);
      return row === undefined ? null : { body: str(row['body'], 'template body'), updatedAt: date(row['updated_at'], 'template updated_at') };
    },
    async upsertTemplate(t, event, channel, body) {
      const [row] = await t.query(
        `INSERT INTO message_templates (org_id, event, channel, body) VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, event, channel) DO UPDATE SET body = EXCLUDED.body RETURNING body, updated_at`,
        [t.orgId, event, channel, body],
      );
      if (row === undefined) throw new StoredDataError('the template was not returned');
      return { body: str(row['body'], 'template body'), updatedAt: date(row['updated_at'], 'template updated_at') };
    },
    async listUserRules(t, userId) {
      const rows = await t.query('SELECT severity, steps, quiet_hours, only_on_shift FROM user_rules WHERE org_id = $1 AND user_id = $2 ORDER BY severity', [t.orgId, userId]);
      return rows.map((row) => ({ severity: str(row['severity'], 'rule severity'), steps: row['steps'], quietHours: row['quiet_hours'] ?? null, onlyOnShift: row['only_on_shift'] === true }));
    },
    async replaceUserRules(t, userId, rules) {
      await t.query('DELETE FROM user_rules WHERE org_id = $1 AND user_id = $2', [t.orgId, userId]);
      for (const rule of rules) {
        await t.query('INSERT INTO user_rules (org_id, user_id, severity, steps, quiet_hours, only_on_shift) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)', [
          t.orgId,
          userId,
          rule.severity,
          JSON.stringify(rule.steps),
          rule.quietHours === null ? null : JSON.stringify(rule.quietHours),
          rule.onlyOnShift,
        ]);
      }
    },
    async readRecovery(t, userId) {
      const [row] = await t.query('SELECT notify_recovery FROM user_notification_settings WHERE org_id = $1 AND user_id = $2', [t.orgId, userId]);
      return row === undefined ? null : flagOf(row['notify_recovery'], 'recovery switch');
    },
    async lockMembership(t, userId) {
      const member = await t.query('SELECT 1 AS member FROM memberships WHERE org_id = $1 AND user_id = $2 FOR KEY SHARE', [t.orgId, userId]);
      return member.length === 1;
    },
    async writeRecovery(t, userId, value) {
      const [row] = await t.query(
        `INSERT INTO user_notification_settings (org_id, user_id, notify_recovery) VALUES ($1, $2, $3)
         ON CONFLICT (org_id, user_id) DO UPDATE SET notify_recovery = EXCLUDED.notify_recovery RETURNING notify_recovery`,
        [t.orgId, userId, value],
      );
      if (row === undefined) throw new StoredDataError('the recovery switch was not returned');
      return flagOf(row['notify_recovery'], 'recovery switch');
    },
    async lockSecrets(t, names) {
      const out = new Map<string, ReferencedSecret>();
      const wanted = [...new Set(names)].sort();
      if (wanted.length === 0) return out;
      const { models, transaction } = t;
      const rows = await models.Secret.findAll({ attributes: ['id', 'name', 'type'], where: { name: wanted }, order: [['name', 'ASC']], transaction, lock: transaction.LOCK.SHARE });
      const values = rows.length === 0 ? [] : await models.SecretValue.findAll({ attributes: ['secretId', 'envId'], where: { secretId: rows.map((row) => row.id) }, transaction });
      for (const row of rows) {
        out.set(row.name, { id: row.id, name: row.name, type: row.type, valueEnvIds: values.filter((v) => v.secretId === row.id).map((v) => v.envId) });
      }
      return out;
    },
    readSecretValues(t, secretId, places) {
      return readValues(t, keyring, logger, secretId, places);
    },
  };
}

/**
 * The webhook channels of the company that sign with the secret of this name (`hmac_secret: {secret: name}`). For the secrets module
 * (T-033); the secrets module now reads channelsNamingSecret below (usage.ts `channelUses`, T-370), this count stays for its callers.
 */
export async function webhookChannelsSigningWith(t: Tenant, name: string): Promise<number> {
  return count(
    await t.query("SELECT count(*)::text AS n FROM notification_channels WHERE org_id = $1 AND type = 'webhook' AND config -> 'hmac_secret' ->> 'secret' = $2", [t.orgId, name]),
  );
}

/** A channel that names a secret: a webhook that signs with it (`hmac_secret`), a telegram channel whose company bot it is (`bot_token`). */
export interface SecretChannel {
  readonly id: string;
  readonly name: string;
  readonly type: 'webhook' | 'telegram';
}

/** The channels that name a secret: the first `limit` by name, and how many of each kind there are in all. */
export interface SecretChannels {
  readonly named: readonly SecretChannel[];
  readonly webhooks: number;
  readonly telegrams: number;
}

/** A count as Postgres answers it (bigint as text, or a number); anything else is a fault of the database, never "no channel". */
const strictCount = (value: unknown, what: string): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new StoredDataError(`${what} is not a count`);
  return n;
};

/**
 * The channels of the company that name the secret of this name (T-370, owner answer to the T-177 question of 2026-12-20): webhook
 * channels whose `hmac_secret` and telegram channels whose `bot_token` is `{secret: name}`, enabled or not, the same places and types
 * the channels API saves (channels.ts secretRefsOf, the contract puts `bot_token` on telegram only). For the secrets module (usage.ts
 * `channelUses`): a deletion, rename or retype is refused naming them, and a value written under the name must fit them. ONE statement:
 * the first `limit` channels by name (then id), each row carrying the totals of the whole match (a window over the filtered rows, before
 * the LIMIT), so the refusal can say how many more there are. Only ids, names and types leave it: never the config (a webhook URL or a
 * chat id) nor a value.
 */
export async function channelsNamingSecret(t: Tenant, name: string, limit: number): Promise<SecretChannels> {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('channels naming a secret: bad limit');
  const rows = await t.query(
    `SELECT id, name, type,
            (count(*) FILTER (WHERE type = 'webhook') OVER ())::text AS webhooks,
            (count(*) FILTER (WHERE type = 'telegram') OVER ())::text AS telegrams
       FROM notification_channels
      WHERE org_id = $1
        AND ((type = 'webhook' AND config -> 'hmac_secret' ->> 'secret' = $2)
          OR (type = 'telegram' AND config -> 'bot_token' ->> 'secret' = $2))
      ORDER BY name, id
      LIMIT $3`,
    [t.orgId, name, limit],
  );
  const first = rows[0];
  if (first === undefined) return { named: [], webhooks: 0, telegrams: 0 };
  const named = rows.map((row): SecretChannel => {
    const type = str(row['type'], 'channel type');
    if (type !== 'webhook' && type !== 'telegram') throw new StoredDataError('a channel naming a secret is neither a webhook nor a telegram channel');
    return { id: str(row['id'], 'channel id'), name: str(row['name'], 'channel name'), type };
  });
  const webhooks = strictCount(first['webhooks'], 'webhook channels');
  const telegrams = strictCount(first['telegrams'], 'telegram channels');
  if (webhooks + telegrams < named.length) throw new StoredDataError('the channels naming a secret do not add up');
  return { named, webhooks, telegrams };
}
