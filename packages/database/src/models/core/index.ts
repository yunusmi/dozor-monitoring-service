import type { Sequelize } from 'sequelize';
import {
  defineAgent,
  defineApiToken,
  defineAuditLog,
  defineDomainVerification,
  defineEnvironment,
  defineInvite,
  defineMembership,
  defineOrg,
  defineOrgSettings,
  defineUserNotificationSettings,
} from './company.ts';
import {
  defineAccountAuditLog,
  defineBackupCode,
  defineEmailCode,
  definePairingCode,
  definePasswordResetToken,
  defineRefreshToken,
  defineSession,
  defineUser,
  defineUserCredential,
  defineUserIdentity,
} from './identity.ts';
import { defineAccountIdempotencyKey, defineIdempotencyKey } from './idempotency.ts';
import { defineCheck, defineSecret, defineSecretValue, defineService, defineServiceDep, defineServiceEnv } from './services.ts';

/** The models of one database: a new set of classes per Sequelize instance, never shared between clients. */
export function defineCoreModels(sequelize: Sequelize) {
  return {
    User: defineUser(sequelize),
    UserCredential: defineUserCredential(sequelize),
    UserIdentity: defineUserIdentity(sequelize),
    Session: defineSession(sequelize),
    RefreshToken: defineRefreshToken(sequelize),
    EmailCode: defineEmailCode(sequelize),
    PasswordResetToken: definePasswordResetToken(sequelize),
    BackupCode: defineBackupCode(sequelize),
    PairingCode: definePairingCode(sequelize),
    AccountAuditLog: defineAccountAuditLog(sequelize),
    Org: defineOrg(sequelize),
    OrgSettings: defineOrgSettings(sequelize),
    Environment: defineEnvironment(sequelize),
    Membership: defineMembership(sequelize),
    UserNotificationSettings: defineUserNotificationSettings(sequelize),
    Invite: defineInvite(sequelize),
    ApiToken: defineApiToken(sequelize),
    Agent: defineAgent(sequelize),
    AuditLog: defineAuditLog(sequelize),
    DomainVerification: defineDomainVerification(sequelize),
    Service: defineService(sequelize),
    ServiceEnv: defineServiceEnv(sequelize),
    ServiceDep: defineServiceDep(sequelize),
    Check: defineCheck(sequelize),
    Secret: defineSecret(sequelize),
    SecretValue: defineSecretValue(sequelize),
    IdempotencyKey: defineIdempotencyKey(sequelize),
    AccountIdempotencyKey: defineAccountIdempotencyKey(sequelize),
  };
}
export type CoreModels = ReturnType<typeof defineCoreModels>;

export type { Json, JsonObject } from './columns.ts';
export * from './access-loaders.ts';
export * from './lookups.ts';
export * from './values.ts';
