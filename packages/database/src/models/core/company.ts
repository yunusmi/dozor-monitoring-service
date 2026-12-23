import { type CreationOptional, DataTypes, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import {
  bytes,
  citext,
  filled,
  flag,
  id,
  inetOrNull,
  integer,
  type JsonObject,
  jsonOrNull,
  text,
  textOrNull,
  texts,
  time,
  timeOrNull,
  uuid,
  uuidOrNull,
  uuidPk,
  uuids,
} from './columns.ts';
import type {
  AGENT_STATUSES,
  API_TOKEN_SCOPES,
  AUDIT_ACTOR_TYPES,
  AUDIT_SOURCES,
  DOMAIN_METHODS,
  INVITE_ROLES,
  REGIONS,
  ROLES,
  SCOPE_KINDS,
} from './values.ts';

// The primary key of a tenant table is (org_id, id). The models name only `id`: inside a tenant scope it is unique, and
// findByPk(id) of a two-column key would compare the wrong column. `orgId` is given on create and checked by the policy.

export function defineOrg(sequelize: Sequelize) {
  class Org extends Model<InferAttributes<Org>, InferCreationAttributes<Org>> {
    declare id: CreationOptional<string>;
    declare name: string;
    declare slug: string;
    declare region: (typeof REGIONS)[number];
    declare timezone: string;
    declare aiEnabled: CreationOptional<boolean>;
    declare deletionRequestedAt: CreationOptional<Date | null>;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  Org.init(
    {
      id: id(),
      name: text('name'),
      slug: text('slug'),
      region: text('region'),
      timezone: text('timezone'),
      aiEnabled: flag('ai_enabled', true),
      deletionRequestedAt: timeOrNull('deletion_requested_at'),
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'orgs' },
  );
  return Org;
}

export function defineOrgSettings(sequelize: Sequelize) {
  class OrgSettings extends Model<InferAttributes<OrgSettings>, InferCreationAttributes<OrgSettings>> {
    declare orgId: string;
    declare mfaRequired: CreationOptional<boolean>;
    /** Open (Q-14): "sign-in only via". */
    declare signInOnly: CreationOptional<string | null>;
    declare rawRetentionDays: CreationOptional<number>;
    declare aggregateRetentionDays: CreationOptional<number>;
    declare updatedAt: CreationOptional<Date>;
  }
  OrgSettings.init(
    {
      orgId: uuidPk('org_id'),
      mfaRequired: flag('mfa_required', false),
      signInOnly: textOrNull('sign_in_only'),
      rawRetentionDays: integer('raw_retention_days', 30),
      aggregateRetentionDays: integer('aggregate_retention_days', 400),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'org_settings' },
  );
  return OrgSettings;
}

export function defineEnvironment(sequelize: Sequelize) {
  class Environment extends Model<InferAttributes<Environment>, InferCreationAttributes<Environment>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare name: string;
    declare key: string;
    declare oncallEnabled: boolean;
    declare copiedFrom: CreationOptional<string | null>;
    /** Q-65: archived (hidden, checks stop), restorable for 30 days; then the janitor deletes what belongs to it. */
    declare archivedAt: CreationOptional<Date | null>;
    declare createdAt: CreationOptional<Date>;
  }
  Environment.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      name: text('name'),
      key: text('key'),
      oncallEnabled: { type: DataTypes.BOOLEAN, field: 'oncall_enabled', allowNull: false },
      copiedFrom: uuidOrNull('copied_from'),
      archivedAt: timeOrNull('archived_at'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'environments' },
  );
  return Environment;
}

export function defineMembership(sequelize: Sequelize) {
  class Membership extends Model<InferAttributes<Membership>, InferCreationAttributes<Membership>> {
    declare orgId: string;
    declare userId: string;
    declare role: (typeof ROLES)[number];
    /** 'all' or 'list'; read through toEnvScope of access-loaders.ts. */
    declare scopeKind: (typeof SCOPE_KINDS)[number];
    declare envScope: string[];
    declare teams: CreationOptional<string[]>;
    declare createdAt: CreationOptional<Date>;
  }
  Membership.init(
    {
      orgId: uuidPk('org_id'),
      userId: uuidPk('user_id'),
      role: text('role'),
      scopeKind: text('scope_kind'),
      envScope: uuids('env_scope'),
      teams: { ...texts('teams'), defaultValue: [] },
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'memberships' },
  );
  return Membership;
}

export function defineUserNotificationSettings(sequelize: Sequelize) {
  /**
   * Personal notification settings of a member in one company that are not a rule per severity (T-416, migration 0004-17). No row: the
   * member never chose (the API answers its default, the notifier applies recoveryWithoutChoice). Goes with the membership.
   */
  class UserNotificationSettings extends Model<InferAttributes<UserNotificationSettings>, InferCreationAttributes<UserNotificationSettings>> {
    declare orgId: string;
    declare userId: string;
    /** M5 «Recovery»: a recovery message reaches the member through their personal contacts. */
    declare notifyRecovery: boolean;
    declare updatedAt: CreationOptional<Date>;
  }
  UserNotificationSettings.init(
    {
      orgId: uuidPk('org_id'),
      userId: uuidPk('user_id'),
      notifyRecovery: { type: DataTypes.BOOLEAN, field: 'notify_recovery', allowNull: false },
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'user_notification_settings' },
  );
  return UserNotificationSettings;
}

export function defineInvite(sequelize: Sequelize) {
  class Invite extends Model<InferAttributes<Invite>, InferCreationAttributes<Invite>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare email: string;
    declare role: (typeof INVITE_ROLES)[number];
    declare scopeKind: (typeof SCOPE_KINDS)[number];
    declare envScope: string[];
    /** null: the inviter has left, the invite is unusable (Q-51). */
    declare invitedBy: CreationOptional<string | null>;
    declare tokenHash: Buffer;
    /** Free labels as in memberships.teams (migration 0004-11): the new member gets them at acceptance. Fixed when the invite is made. */
    declare teams: CreationOptional<string[]>;
    declare createdAt: CreationOptional<Date>;
    declare expiresAt: Date;
    declare acceptedAt: CreationOptional<Date | null>;
  }
  Invite.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      email: citext('email'),
      role: text('role'),
      scopeKind: text('scope_kind'),
      envScope: uuids('env_scope'),
      invitedBy: uuidOrNull('invited_by'),
      tokenHash: bytes('token_hash'),
      teams: { ...texts('teams'), defaultValue: [] },
      createdAt: filled('created_at'),
      expiresAt: time('expires_at'),
      acceptedAt: timeOrNull('accepted_at'),
    },
    { sequelize, tableName: 'invites' },
  );
  return Invite;
}

export function defineApiToken(sequelize: Sequelize) {
  class ApiToken extends Model<InferAttributes<ApiToken>, InferCreationAttributes<ApiToken>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare name: string;
    declare tokenHash: Buffer;
    /** Mask for lists, not a secret. */
    declare mask: string;
    declare scopes: (typeof API_TOKEN_SCOPES)[number][];
    declare scopeKind: (typeof SCOPE_KINDS)[number];
    declare envScope: string[];
    /** null: the creator has left, the token has no rights (Q-39). */
    declare createdBy: CreationOptional<string | null>;
    declare createdAt: CreationOptional<Date>;
    declare expiresAt: CreationOptional<Date | null>;
    declare lastUsedAt: CreationOptional<Date | null>;
  }
  ApiToken.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      name: text('name'),
      tokenHash: bytes('token_hash'),
      mask: text('mask'),
      scopes: texts('scopes'),
      scopeKind: text('scope_kind'),
      envScope: uuids('env_scope'),
      createdBy: uuidOrNull('created_by'),
      createdAt: filled('created_at'),
      expiresAt: timeOrNull('expires_at'),
      lastUsedAt: timeOrNull('last_used_at'),
    },
    { sequelize, tableName: 'api_tokens' },
  );
  return ApiToken;
}

export function defineAgent(sequelize: Sequelize) {
  class Agent extends Model<InferAttributes<Agent>, InferCreationAttributes<Agent>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare name: string;
    declare tokenHash: Buffer;
    declare version: CreationOptional<string | null>;
    declare envIds: string[];
    declare lastSeenAt: CreationOptional<Date | null>;
    declare ip: CreationOptional<string | null>;
    declare status: CreationOptional<(typeof AGENT_STATUSES)[number]>;
    declare createdAt: CreationOptional<Date>;
    /** When the stored list of discovered services was received (T-252, migration 0003-96); null: none reported yet. */
    declare discoveredAt: CreationOptional<Date | null>;
    /** The time of the connection that sent that list: a list of an older connection never replaces it. */
    declare discoveryConnectedAt: CreationOptional<Date | null>;
  }
  Agent.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      name: text('name'),
      tokenHash: bytes('token_hash'),
      version: textOrNull('version'),
      envIds: uuids('env_ids'),
      lastSeenAt: timeOrNull('last_seen_at'),
      ip: inetOrNull('ip'),
      status: { ...text('status'), defaultValue: 'offline' },
      createdAt: filled('created_at'),
      discoveredAt: timeOrNull('discovered_at'),
      discoveryConnectedAt: timeOrNull('discovery_connected_at'),
    },
    { sequelize, tableName: 'agents' },
  );
  return Agent;
}

export function defineAuditLog(sequelize: Sequelize) {
  class AuditLog extends Model<InferAttributes<AuditLog>, InferCreationAttributes<AuditLog>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare actorType: (typeof AUDIT_ACTOR_TYPES)[number];
    declare actorId: CreationOptional<string | null>;
    declare action: string;
    declare objectType: string;
    declare objectId: CreationOptional<string | null>;
    declare envId: CreationOptional<string | null>;
    declare diff: CreationOptional<JsonObject | null>;
    declare source: (typeof AUDIT_SOURCES)[number];
    declare at: CreationOptional<Date>;
  }
  AuditLog.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      actorType: text('actor_type'),
      actorId: uuidOrNull('actor_id'),
      action: text('action'),
      objectType: text('object_type'),
      objectId: textOrNull('object_id'),
      envId: uuidOrNull('env_id'),
      diff: jsonOrNull('diff'),
      source: text('source'),
      at: filled('at'),
    },
    { sequelize, tableName: 'audit_log' },
  );
  return AuditLog;
}

export function defineDomainVerification(sequelize: Sequelize) {
  class DomainVerification extends Model<InferAttributes<DomainVerification>, InferCreationAttributes<DomainVerification>> {
    declare orgId: string;
    declare id: CreationOptional<string>;
    declare domain: string;
    declare method: (typeof DOMAIN_METHODS)[number];
    /** Published by the customer in DNS or in a file: not a secret. */
    declare challenge: string;
    declare verifiedAt: CreationOptional<Date | null>;
    declare lastCheckedAt: CreationOptional<Date | null>;
    declare createdAt: CreationOptional<Date>;
  }
  DomainVerification.init(
    {
      orgId: uuid('org_id'),
      id: id(),
      domain: text('domain'),
      method: text('method'),
      challenge: text('challenge'),
      verifiedAt: timeOrNull('verified_at'),
      lastCheckedAt: timeOrNull('last_checked_at'),
      createdAt: filled('created_at'),
    },
    { sequelize, tableName: 'domain_verifications' },
  );
  return DomainVerification;
}
