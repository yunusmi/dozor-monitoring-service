// Alert rules and the digest settings of a company. NOT MIGRATED YET: the tables `alert_rules`, `alert_rule_overrides` and
// `digest_settings` do not exist in packages/database (outside the owns of T-061); the migration this store is written against is in
// README.md. Until it lands, module.ts does not register the controllers of rules.controller.ts, so no route answers 500 for a missing
// table (as T-053 did with telegram_chat_problems). Raw statements in the scope of the request, `org_id = $1` everywhere; writers lock
// the company row FOR NO KEY UPDATE first (AlertingStore.lockCompany).
import type { Tenant } from './store.ts';

type Row = Readonly<Record<string, unknown>>;

export interface StoredDigest {
  readonly enabled: boolean;
  readonly time: string;
  readonly timezone: string;
  readonly sections: readonly string[];
  /** When the digest was last switched on: core digestDue counts slots after it (enabling at 10:00 does not send 09:00). */
  readonly enabledAt: Date | null;
}

export interface EnvironmentRow {
  readonly id: string;
  readonly archived: boolean;
}

export interface SettingsStore {
  /** Every environment of the company, archived ones marked. */
  environments(t: Tenant): Promise<EnvironmentRow[]>;
  /** The time zone of the company (orgs.timezone): the zone of a digest never saved. */
  companyTimeZone(t: Tenant): Promise<string>;
  readRules(t: Tenant): Promise<{ defaults: unknown; overrides: { envId: string; rules: unknown }[] }>;
  writeRules(t: Tenant, defaults: unknown, upserts: readonly { envId: string; rules: unknown }[], deletes: readonly string[]): Promise<void>;
  readDigest(t: Tenant): Promise<StoredDigest | null>;
  writeDigest(t: Tenant, digest: StoredDigest): Promise<void>;
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

export function sqlSettingsStore(): SettingsStore {
  return {
    async environments(t) {
      const rows = await t.models.Environment.findAll({ attributes: ['id', 'archivedAt'], transaction: t.transaction });
      return rows.map((row) => ({ id: row.id, archived: row.archivedAt !== null && row.archivedAt !== undefined }));
    },
    async companyTimeZone(t) {
      const org = await t.models.Org.findOne({ attributes: ['timezone'], where: { id: t.orgId }, transaction: t.transaction });
      return org?.timezone ?? 'UTC';
    },
    async readRules(t) {
      const [head] = await t.query('SELECT defaults FROM alert_rules WHERE org_id = $1', [t.orgId]);
      const rows = await t.query('SELECT env_id, rules FROM alert_rule_overrides WHERE org_id = $1 ORDER BY env_id', [t.orgId]);
      return { defaults: head?.['defaults'] ?? null, overrides: rows.map((row: Row) => ({ envId: str(row['env_id']), rules: row['rules'] })) };
    },
    async writeRules(t, defaults, upserts, deletes) {
      await t.query(
        `INSERT INTO alert_rules (org_id, defaults) VALUES ($1, $2::jsonb) ON CONFLICT (org_id) DO UPDATE SET defaults = EXCLUDED.defaults`,
        [t.orgId, JSON.stringify(defaults)],
      );
      if (deletes.length > 0) await t.query('DELETE FROM alert_rule_overrides WHERE org_id = $1 AND env_id = ANY ($2::uuid[])', [t.orgId, [...deletes]]);
      for (const o of upserts) {
        await t.query(
          `INSERT INTO alert_rule_overrides (org_id, env_id, rules) VALUES ($1, $2, $3::jsonb) ON CONFLICT (org_id, env_id) DO UPDATE SET rules = EXCLUDED.rules`,
          [t.orgId, o.envId, JSON.stringify(o.rules)],
        );
      }
    },
    async readDigest(t) {
      const [row] = await t.query('SELECT enabled, send_time, timezone, sections, enabled_at FROM digest_settings WHERE org_id = $1', [t.orgId]);
      if (row === undefined) return null;
      const sections = Array.isArray(row['sections']) ? (row['sections'] as unknown[]).filter((s): s is string => typeof s === 'string') : [];
      const at = row['enabled_at'];
      return { enabled: row['enabled'] === true, time: str(row['send_time']), timezone: str(row['timezone']), sections, enabledAt: at instanceof Date ? at : null };
    },
    async writeDigest(t, d) {
      await t.query(
        `INSERT INTO digest_settings (org_id, enabled, send_time, timezone, sections, enabled_at) VALUES ($1, $2, $3, $4, $5::text[], $6)
         ON CONFLICT (org_id) DO UPDATE SET enabled = EXCLUDED.enabled, send_time = EXCLUDED.send_time, timezone = EXCLUDED.timezone,
           sections = EXCLUDED.sections, enabled_at = EXCLUDED.enabled_at`,
        [t.orgId, d.enabled, d.time, d.timezone, [...d.sections], d.enabledAt],
      );
    },
  };
}
