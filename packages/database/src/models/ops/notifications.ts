import { type CreationOptional, DataTypes, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import {
  bigintOrNull,
  bytes,
  filled,
  flag,
  id,
  integer,
  json,
  type Json,
  type JsonObject,
  jsonOrNull,
  requiredFlag,
  serialPk,
  text,
  time,
  timeOrNull,
  uuid,
  uuidPk,
} from './columns.ts';
import type { OutboxMessage } from '@dozor/core/notify';
import type { SEVERITIES } from '../core/values.ts';
import type { CHANNEL_TYPES, DEVICE_PLATFORMS, NOTIFY_EVENTS, OUTBOX_KINDS, OUTBOX_STATUSES, PERSONAL_CHANNELS } from './values.ts';

export function defineNotificationChannel(sequelize: Sequelize) {
  /** config holds references to `secrets` (bot token, HMAC key), never a value. */
  class NotificationChannel extends Model<InferAttributes<NotificationChannel>, InferCreationAttributes<NotificationChannel>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare type: (typeof CHANNEL_TYPES)[number];
    declare name: string;
    declare config: JsonObject;
    declare enabled: CreationOptional<boolean>;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  NotificationChannel.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      type: text('type'),
      name: text('name'),
      config: json('config'),
      enabled: flag('enabled', true),
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'notification_channels' },
  );
  return NotificationChannel;
}

export function defineRoute(sequelize: Sequelize) {
  class Route extends Model<InferAttributes<Route>, InferCreationAttributes<Route>> {
    declare orgId: string;
    declare event: (typeof NOTIFY_EVENTS)[number];
    declare channelId: string;
  }
  Route.init(
    { orgId: uuidPk('org_id'), event: { ...text('event'), primaryKey: true }, channelId: uuidPk('channel_id') },
    { sequelize, tableName: 'routes' },
  );
  return Route;
}

export function defineMessageTemplate(sequelize: Sequelize) {
  class MessageTemplate extends Model<InferAttributes<MessageTemplate>, InferCreationAttributes<MessageTemplate>> {
    declare orgId: string;
    declare event: (typeof NOTIFY_EVENTS)[number];
    declare channel: (typeof CHANNEL_TYPES)[number];
    declare body: string;
    declare updatedAt: CreationOptional<Date>;
  }
  MessageTemplate.init(
    {
      orgId: uuidPk('org_id'),
      event: { ...text('event'), primaryKey: true },
      channel: { ...text('channel'), primaryKey: true },
      body: text('body'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'message_templates' },
  );
  return MessageTemplate;
}

export function defineUserContact(sequelize: Sequelize) {
  /** A row of an account; every company the person is a member of reads it (the notifier works per company). */
  class UserContact extends Model<InferAttributes<UserContact>, InferCreationAttributes<UserContact>> {
    declare userId: string;
    declare id: CreationOptional<string>;
    declare type: (typeof PERSONAL_CHANNELS)[number];
    declare value: string;
    declare verifiedAt: CreationOptional<Date | null>;
    declare createdAt: CreationOptional<Date>;
  }
  UserContact.init(
    {
      userId: uuid('user_id'),
      id: id(),
      type: text('type'),
      value: text('value'),
      verifiedAt: timeOrNull('verified_at'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'user_contacts' },
  );
  return UserContact;
}

export function defineDevice(sequelize: Sequelize) {
  /** The push token is the address of a device at Apple or Google, stored plainly (see notSecret of the area); never sent back by the API. */
  class Device extends Model<InferAttributes<Device>, InferCreationAttributes<Device>> {
    declare userId: string;
    declare id: CreationOptional<string>;
    declare platform: (typeof DEVICE_PLATFORMS)[number];
    declare pushToken: string;
    declare criticalAllowed: boolean;
    declare lastSeenAt: CreationOptional<Date>;
    declare createdAt: CreationOptional<Date>;
  }
  Device.init(
    {
      userId: uuid('user_id'),
      id: id(),
      platform: text('platform'),
      pushToken: text('push_token'),
      criticalAllowed: requiredFlag('critical_allowed'),
      lastSeenAt: filled('last_seen_at'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'devices' },
  );
  return Device;
}

export function defineDeviceClaim(sequelize: Sequelize) {
  /**
   * The right of one registration to take a push token from other accounts (T-314, migration 0004-02): the SHA-256 of the token, a row of
   * the caller that lets its transaction read and delete the devices rows of exactly that token. Written and deleted again inside the
   * transaction of POST /me/devices, so the table is empty outside one; the key is the hash alone, so two registrations of a token wait.
   */
  class DeviceClaim extends Model<InferAttributes<DeviceClaim>, InferCreationAttributes<DeviceClaim>> {
    declare userId: string;
    declare tokenHash: Buffer;
  }
  DeviceClaim.init(
    {
      userId: uuid('user_id'),
      tokenHash: { ...bytes('token_hash'), primaryKey: true },
    },
    { sequelize, tableName: 'device_claims' },
  );
  return DeviceClaim;
}

export function defineUserRule(sequelize: Sequelize) {
  /** core/notify UserRule of a member in one company. */
  class UserRule extends Model<InferAttributes<UserRule>, InferCreationAttributes<UserRule>> {
    declare orgId: string;
    declare userId: string;
    declare severity: (typeof SEVERITIES)[number];
    declare steps: readonly Json[];
    declare quietHours: CreationOptional<JsonObject | null>;
    declare onlyOnShift: CreationOptional<boolean>;
    declare updatedAt: CreationOptional<Date>;
  }
  UserRule.init(
    {
      orgId: uuidPk('org_id'),
      userId: uuidPk('user_id'),
      severity: { ...text('severity'), primaryKey: true },
      steps: json('steps'),
      quietHours: jsonOrNull('quiet_hours'),
      onlyOnShift: flag('only_on_shift', false),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'user_rules' },
  );
  return UserRule;
}

export function defineOutbox(sequelize: Sequelize) {
  /**
   * core/notify OutboxMessage. Written in the transaction of the change that causes it; the app writes kind, payload, max_attempts and
   * due_at only (next_retry_at is NULL in a new row), the relay (dozor_system) moves the delivery state. The id is a bigint, read as a string.
   */
  class Outbox extends Model<InferAttributes<Outbox>, InferCreationAttributes<Outbox>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare kind: (typeof OUTBOX_KINDS)[number];
    declare payload: JsonObject;
    declare status: CreationOptional<(typeof OUTBOX_STATUSES)[number]>;
    declare attempts: CreationOptional<number>;
    declare maxAttempts: CreationOptional<number>;
    declare createdAt: CreationOptional<Date>;
    declare dueAt: CreationOptional<Date | null>;
    declare nextRetryAt: CreationOptional<Date | null>;
    declare lastAttemptAt: CreationOptional<Date | null>;
    declare retryDelayMs: CreationOptional<string | null>;
  }
  Outbox.init(
    {
      orgId: uuid('org_id'),
      id: serialPk('id'),
      kind: text('kind'),
      payload: json('payload'),
      status: { ...text('status'), defaultValue: 'pending' },
      attempts: integer('attempts', 0),
      maxAttempts: integer('max_attempts', 5),
      createdAt: filled('created_at'),
      dueAt: timeOrNull('due_at'),
      nextRetryAt: timeOrNull('next_retry_at'),
      lastAttemptAt: timeOrNull('last_attempt_at'),
      retryDelayMs: bigintOrNull('retry_delay_ms'),
    },
    { sequelize, tableName: 'outbox' },
  );
  return Outbox;
}

export function defineIncidentPage(sequelize: Sequelize) {
  /**
   * A person paged about an incident (T-380, migration 0004-16): one row per member and fanned-out message (`messageId`, the outbox id,
   * a bigint read as a string). Written by the notifier's fan-out with ON CONFLICT DO NOTHING, read by the analytics; never changed.
   * `at` is when the person's first delivery of that page was due. The member who leaves takes the rows along.
   */
  class IncidentPage extends Model<InferAttributes<IncidentPage>, InferCreationAttributes<IncidentPage>> {
    declare orgId: string;
    declare messageId: string;
    declare userId: string;
    declare incidentId: string;
    declare at: Date;
  }
  IncidentPage.init(
    {
      orgId: uuidPk('org_id'),
      messageId: { type: DataTypes.BIGINT, field: 'message_id', allowNull: false, primaryKey: true },
      userId: uuidPk('user_id'),
      incidentId: uuid('incident_id'),
      at: time('at'),
    },
    { sequelize, tableName: 'incident_pages' },
  );
  return IncidentPage;
}

/** core/notify OutboxMessage of a row: integer epoch milliseconds, the bigint delay as a number. */
export function toCoreOutboxMessage(row: {
  readonly status: (typeof OUTBOX_STATUSES)[number];
  readonly attempts: number;
  readonly createdAt: Date;
  readonly dueAt: Date | null;
  readonly nextRetryAt: Date | null;
  readonly lastAttemptAt: Date | null;
  readonly retryDelayMs: string | null;
}): OutboxMessage {
  const ms = (value: Date | null): number | null => (value === null ? null : value.getTime());
  return {
    status: row.status,
    attempts: row.attempts,
    createdAtMs: row.createdAt.getTime(),
    dueAtMs: ms(row.dueAt),
    nextRetryAtMs: ms(row.nextRetryAt),
    lastAttemptAtMs: ms(row.lastAttemptAt),
    retryDelayMs: row.retryDelayMs === null ? null : Number(row.retryDelayMs),
  };
}
