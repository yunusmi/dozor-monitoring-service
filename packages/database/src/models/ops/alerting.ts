import { type CreationOptional, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import { filled, json, type JsonObject, requiredFlag, text, texts, timeOrNull, uuidPk } from './columns.ts';
import type { SCHEDULED_SEND_KINDS } from './values.ts';

// Alert rules, the digest and once-only sends (T-310, migrations 0003-90 and 0003-93).

export function defineAlertRule(sequelize: Sequelize) {
  /** The company defaults: one document of the contracts `alerting` rules, at most 64 KiB. */
  class AlertRule extends Model<InferAttributes<AlertRule>, InferCreationAttributes<AlertRule>> {
    declare orgId: string;
    declare defaults: JsonObject;
    declare updatedAt: CreationOptional<Date>;
  }
  AlertRule.init(
    { orgId: uuidPk('org_id'), defaults: json('defaults'), updatedAt: filled('updated_at') },
    { sequelize, tableName: 'alert_rules' },
  );
  return AlertRule;
}

export function defineAlertRuleOverride(sequelize: Sequelize) {
  /** The rules of one environment; the environment takes its override along. */
  class AlertRuleOverride extends Model<InferAttributes<AlertRuleOverride>, InferCreationAttributes<AlertRuleOverride>> {
    declare orgId: string;
    declare envId: string;
    declare rules: JsonObject;
    declare updatedAt: CreationOptional<Date>;
  }
  AlertRuleOverride.init(
    { orgId: uuidPk('org_id'), envId: uuidPk('env_id'), rules: json('rules'), updatedAt: filled('updated_at') },
    { sequelize, tableName: 'alert_rule_overrides' },
  );
  return AlertRuleOverride;
}

export function defineDigestSetting(sequelize: Sequelize) {
  /** The daily digest of a company. `sendTime` is 'HH:MM' in `timezone`; `enabledAt` is when it was last switched on, null exactly while it is off. */
  class DigestSetting extends Model<InferAttributes<DigestSetting>, InferCreationAttributes<DigestSetting>> {
    declare orgId: string;
    declare enabled: boolean;
    declare sendTime: string;
    declare timezone: string;
    declare sections: readonly string[];
    declare enabledAt: CreationOptional<Date | null>;
    declare updatedAt: CreationOptional<Date>;
  }
  DigestSetting.init(
    {
      orgId: uuidPk('org_id'),
      enabled: requiredFlag('enabled'),
      sendTime: text('send_time'),
      timezone: text('timezone'),
      sections: texts('sections'),
      enabledAt: timeOrNull('enabled_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'digest_settings' },
  );
  return DigestSetting;
}

export function defineScheduledSend(sequelize: Sequelize) {
  /**
   * A send that happens once across workers (digest, shift reminder, SLO burn alert). Inserted together with its outbox row:
   * `INSERT ... ON CONFLICT DO NOTHING RETURNING`, no row back means another worker sent it. Never changed.
   */
  class ScheduledSend extends Model<InferAttributes<ScheduledSend>, InferCreationAttributes<ScheduledSend>> {
    declare orgId: string;
    declare kind: (typeof SCHEDULED_SEND_KINDS)[number];
    declare key: string;
    declare createdAt: CreationOptional<Date>;
  }
  ScheduledSend.init(
    {
      orgId: uuidPk('org_id'),
      kind: { ...text('kind'), primaryKey: true },
      key: { ...text('key'), primaryKey: true },
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'scheduled_sends' },
  );
  return ScheduledSend;
}
