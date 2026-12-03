import { type CreationOptional, DataTypes, type InferAttributes, type InferCreationAttributes, Model, type Sequelize } from 'sequelize';
import {
  bytes,
  bytesOrNull,
  citext,
  filled,
  id,
  inetOrNull,
  integer,
  type JsonObject,
  jsonOrNull,
  text,
  textOrNull,
  time,
  timeOrNull,
  uuid,
  uuidOrNull,
  uuidPk,
} from './columns.ts';
import type { AUDIT_SOURCES, EMAIL_CODE_PURPOSES, LOCALES, OAUTH_PROVIDERS, SESSION_CLIENTS } from './values.ts';

export function defineUser(sequelize: Sequelize) {
  class User extends Model<InferAttributes<User>, InferCreationAttributes<User>> {
    declare id: CreationOptional<string>;
    declare email: string;
    declare emailVerifiedAt: CreationOptional<Date | null>;
    declare name: CreationOptional<string | null>;
    declare locale: (typeof LOCALES)[number];
    declare timezone: string;
    declare createdAt: CreationOptional<Date>;
    declare updatedAt: CreationOptional<Date>;
  }
  User.init(
    {
      id: id(),
      email: citext('email'),
      emailVerifiedAt: timeOrNull('email_verified_at'),
      name: textOrNull('name'),
      locale: text('locale'),
      timezone: text('timezone'),
      createdAt: filled('created_at'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'users' },
  );
  return User;
}

export function defineUserCredential(sequelize: Sequelize) {
  class UserCredential extends Model<InferAttributes<UserCredential>, InferCreationAttributes<UserCredential>> {
    declare userId: string;
    /** argon2id, null for an account with OAuth only. */
    declare passwordHash: CreationOptional<string | null>;
    declare passwordChangedAt: CreationOptional<Date | null>;
    declare failedPasswordAttempts: CreationOptional<number>;
    declare passwordLockedUntil: CreationOptional<Date | null>;
    /** Envelope of @dozor/crypto, purpose `totp-secret`. */
    declare totpSecretEnc: CreationOptional<Buffer | null>;
    declare totpEnabledAt: CreationOptional<Date | null>;
    /** Last accepted time step, a decimal string (bigint): a code works once. */
    declare totpLastStep: CreationOptional<string | null>;
    declare failedMfaAttempts: CreationOptional<number>;
    declare mfaLockedUntil: CreationOptional<Date | null>;
    declare updatedAt: CreationOptional<Date>;
  }
  UserCredential.init(
    {
      userId: uuidPk('user_id'),
      passwordHash: textOrNull('password_hash'),
      passwordChangedAt: timeOrNull('password_changed_at'),
      failedPasswordAttempts: integer('failed_password_attempts', 0),
      passwordLockedUntil: timeOrNull('password_locked_until'),
      totpSecretEnc: bytesOrNull('totp_secret_enc'),
      totpEnabledAt: timeOrNull('totp_enabled_at'),
      totpLastStep: { type: DataTypes.BIGINT, field: 'totp_last_step', allowNull: true },
      failedMfaAttempts: integer('failed_mfa_attempts', 0),
      mfaLockedUntil: timeOrNull('mfa_locked_until'),
      updatedAt: filled('updated_at'),
    },
    { sequelize, tableName: 'user_credentials' },
  );
  return UserCredential;
}

export function defineUserIdentity(sequelize: Sequelize) {
  class UserIdentity extends Model<InferAttributes<UserIdentity>, InferCreationAttributes<UserIdentity>> {
    declare id: CreationOptional<string>;
    declare userId: string;
    declare provider: (typeof OAUTH_PROVIDERS)[number];
    declare subject: string;
    declare createdAt: CreationOptional<Date>;
  }
  UserIdentity.init(
    { id: id(), userId: uuid('user_id'), provider: text('provider'), subject: text('subject'), createdAt: filled('created_at') },
    { sequelize, tableName: 'user_identities' },
  );
  return UserIdentity;
}

export function defineSession(sequelize: Sequelize) {
  class Session extends Model<InferAttributes<Session>, InferCreationAttributes<Session>> {
    declare id: CreationOptional<string>;
    declare userId: string;
    /** SHA-256 of the cookie (web) or of the current access token (mobile). */
    declare tokenHash: Buffer;
    declare tokenExpiresAt: Date;
    declare client: CreationOptional<(typeof SESSION_CLIENTS)[number] | null>;
    declare device: CreationOptional<string | null>;
    declare ip: CreationOptional<string | null>;
    declare userAgent: CreationOptional<string | null>;
    declare createdAt: CreationOptional<Date>;
    declare lastSeenAt: CreationOptional<Date>;
    declare expiresAt: Date;
    declare revokedAt: CreationOptional<Date | null>;
  }
  Session.init(
    {
      id: id(),
      userId: uuid('user_id'),
      tokenHash: bytes('token_hash'),
      tokenExpiresAt: time('token_expires_at'),
      client: textOrNull('client'),
      device: textOrNull('device'),
      ip: inetOrNull('ip'),
      userAgent: textOrNull('user_agent'),
      createdAt: filled('created_at'),
      lastSeenAt: filled('last_seen_at'),
      expiresAt: time('expires_at'),
      revokedAt: timeOrNull('revoked_at'),
    },
    { sequelize, tableName: 'sessions' },
  );
  return Session;
}

export function defineRefreshToken(sequelize: Sequelize) {
  class RefreshToken extends Model<InferAttributes<RefreshToken>, InferCreationAttributes<RefreshToken>> {
    declare id: CreationOptional<string>;
    declare userId: string;
    declare sessionId: string;
    declare tokenHash: Buffer;
    declare createdAt: CreationOptional<Date>;
    declare expiresAt: Date;
    declare usedAt: CreationOptional<Date | null>;
    declare revokedAt: CreationOptional<Date | null>;
    declare replacedBy: CreationOptional<string | null>;
  }
  RefreshToken.init(
    {
      id: id(),
      userId: uuid('user_id'),
      sessionId: uuid('session_id'),
      tokenHash: bytes('token_hash'),
      createdAt: filled('created_at'),
      expiresAt: time('expires_at'),
      usedAt: timeOrNull('used_at'),
      revokedAt: timeOrNull('revoked_at'),
      replacedBy: uuidOrNull('replaced_by'),
    },
    { sequelize, tableName: 'refresh_tokens' },
  );
  return RefreshToken;
}

export function defineEmailCode(sequelize: Sequelize) {
  class EmailCode extends Model<InferAttributes<EmailCode>, InferCreationAttributes<EmailCode>> {
    declare id: CreationOptional<string>;
    declare userId: string;
    declare purpose: (typeof EMAIL_CODE_PURPOSES)[number];
    declare email: string;
    /** `stored` of issueEmailCode: a keyed MAC, never the code. */
    declare codeMac: string;
    declare attempts: CreationOptional<number>;
    declare createdAt: CreationOptional<Date>;
    declare expiresAt: Date;
    declare consumedAt: CreationOptional<Date | null>;
  }
  EmailCode.init(
    {
      id: id(),
      userId: uuid('user_id'),
      purpose: text('purpose'),
      email: citext('email'),
      codeMac: text('code_mac'),
      attempts: integer('attempts', 0),
      createdAt: filled('created_at'),
      expiresAt: time('expires_at'),
      consumedAt: timeOrNull('consumed_at'),
    },
    { sequelize, tableName: 'email_codes' },
  );
  return EmailCode;
}

export function definePasswordResetToken(sequelize: Sequelize) {
  class PasswordResetToken extends Model<InferAttributes<PasswordResetToken>, InferCreationAttributes<PasswordResetToken>> {
    declare id: CreationOptional<string>;
    declare userId: string;
    declare tokenHash: Buffer;
    declare createdAt: CreationOptional<Date>;
    declare expiresAt: Date;
    declare usedAt: CreationOptional<Date | null>;
  }
  PasswordResetToken.init(
    {
      id: id(),
      userId: uuid('user_id'),
      tokenHash: bytes('token_hash'),
      createdAt: filled('created_at'),
      expiresAt: time('expires_at'),
      usedAt: timeOrNull('used_at'),
    },
    { sequelize, tableName: 'password_reset_tokens' },
  );
  return PasswordResetToken;
}

export function defineBackupCode(sequelize: Sequelize) {
  class BackupCode extends Model<InferAttributes<BackupCode>, InferCreationAttributes<BackupCode>> {
    declare id: CreationOptional<string>;
    declare userId: string;
    /** argon2id or a keyed MAC: the code is short. */
    declare codeHash: string;
    declare createdAt: CreationOptional<Date>;
    declare usedAt: CreationOptional<Date | null>;
  }
  BackupCode.init(
    { id: id(), userId: uuid('user_id'), codeHash: text('code_hash'), createdAt: filled('created_at'), usedAt: timeOrNull('used_at') },
    { sequelize, tableName: 'backup_codes' },
  );
  return BackupCode;
}

export function definePairingCode(sequelize: Sequelize) {
  class PairingCode extends Model<InferAttributes<PairingCode>, InferCreationAttributes<PairingCode>> {
    declare id: CreationOptional<string>;
    declare userId: string;
    declare tokenHash: Buffer;
    declare createdAt: CreationOptional<Date>;
    declare expiresAt: Date;
    declare usedAt: CreationOptional<Date | null>;
  }
  PairingCode.init(
    {
      id: id(),
      userId: uuid('user_id'),
      tokenHash: bytes('token_hash'),
      createdAt: filled('created_at'),
      expiresAt: time('expires_at'),
      usedAt: timeOrNull('used_at'),
    },
    { sequelize, tableName: 'pairing_codes' },
  );
  return PairingCode;
}

export function defineAccountAuditLog(sequelize: Sequelize) {
  class AccountAuditLog extends Model<InferAttributes<AccountAuditLog>, InferCreationAttributes<AccountAuditLog>> {
    declare id: CreationOptional<string>;
    declare userId: string;
    declare action: string;
    declare objectType: string;
    declare objectId: CreationOptional<string | null>;
    declare diff: CreationOptional<JsonObject | null>;
    declare source: (typeof AUDIT_SOURCES)[number];
    declare at: CreationOptional<Date>;
  }
  AccountAuditLog.init(
    {
      id: id(),
      userId: uuid('user_id'),
      action: text('action'),
      objectType: text('object_type'),
      objectId: textOrNull('object_id'),
      diff: jsonOrNull('diff'),
      source: text('source'),
      at: filled('at'),
    },
    { sequelize, tableName: 'account_audit_log' },
  );
  return AccountAuditLog;
}
