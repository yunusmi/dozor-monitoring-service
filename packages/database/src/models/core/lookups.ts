// Sign-in lookups: the row is found before the company or the account is known. Each runs in its own transaction that can see only the
// row with exactly this value, returns ids and nothing else, and the caller goes on in `db.user` or `db.tenant`, where expiry, lockout,
// revocation and rights are checked. A hit is NOT an authentication.
import type { AppDatabase, LookupValue } from '../../client/index.ts';
import type { CoreModels } from './index.ts';

export type CoreDatabase = Pick<AppDatabase<CoreModels>, 'lookup'>;

export async function findUserIdByEmail(db: CoreDatabase, email: string): Promise<string | null> {
  return db.lookup('email', email, async ({ models, transaction }) => {
    const row = await models.User.findOne({ where: { email }, attributes: ['id'], transaction });
    return row?.id ?? null;
  });
}

export async function findUserIdByIdentity(db: CoreDatabase, identity: LookupValue['identity']): Promise<string | null> {
  return db.lookup('identity', identity, async ({ models, transaction }) => {
    const { provider, subject } = identity;
    const row = await models.UserIdentity.findOne({ where: { provider, subject }, attributes: ['userId'], transaction });
    return row?.userId ?? null;
  });
}

export async function findSessionByTokenHash(db: CoreDatabase, hash: Uint8Array): Promise<{ sessionId: string; userId: string } | null> {
  return db.lookup('hash', hash, async ({ models, transaction }) => {
    const row = await models.Session.findOne({ where: { tokenHash: Buffer.from(hash) }, attributes: ['id', 'userId'], transaction });
    return row === null ? null : { sessionId: row.id, userId: row.userId };
  });
}

export async function findRefreshTokenByHash(db: CoreDatabase, hash: Uint8Array): Promise<{ refreshTokenId: string; userId: string } | null> {
  return db.lookup('hash', hash, async ({ models, transaction }) => {
    const row = await models.RefreshToken.findOne({ where: { tokenHash: Buffer.from(hash) }, attributes: ['id', 'userId'], transaction });
    return row === null ? null : { refreshTokenId: row.id, userId: row.userId };
  });
}

export async function findPasswordResetByHash(db: CoreDatabase, hash: Uint8Array): Promise<{ resetTokenId: string; userId: string } | null> {
  return db.lookup('hash', hash, async ({ models, transaction }) => {
    const row = await models.PasswordResetToken.findOne({ where: { tokenHash: Buffer.from(hash) }, attributes: ['id', 'userId'], transaction });
    return row === null ? null : { resetTokenId: row.id, userId: row.userId };
  });
}

export async function findPairingCodeByHash(db: CoreDatabase, hash: Uint8Array): Promise<{ pairingCodeId: string; userId: string } | null> {
  return db.lookup('hash', hash, async ({ models, transaction }) => {
    const row = await models.PairingCode.findOne({ where: { tokenHash: Buffer.from(hash) }, attributes: ['id', 'userId'], transaction });
    return row === null ? null : { pairingCodeId: row.id, userId: row.userId };
  });
}

export async function findInviteByHash(db: CoreDatabase, hash: Uint8Array): Promise<{ inviteId: string; orgId: string } | null> {
  return db.lookup('hash', hash, async ({ models, transaction }) => {
    const row = await models.Invite.findOne({ where: { tokenHash: Buffer.from(hash) }, attributes: ['id', 'orgId'], transaction });
    return row === null ? null : { inviteId: row.id, orgId: row.orgId };
  });
}

export async function findApiTokenByHash(db: CoreDatabase, hash: Uint8Array): Promise<{ apiTokenId: string; orgId: string } | null> {
  return db.lookup('hash', hash, async ({ models, transaction }) => {
    const row = await models.ApiToken.findOne({ where: { tokenHash: Buffer.from(hash) }, attributes: ['id', 'orgId'], transaction });
    return row === null ? null : { apiTokenId: row.id, orgId: row.orgId };
  });
}

export async function findAgentByHash(db: CoreDatabase, hash: Uint8Array): Promise<{ agentId: string; orgId: string } | null> {
  return db.lookup('hash', hash, async ({ models, transaction }) => {
    const row = await models.Agent.findOne({ where: { tokenHash: Buffer.from(hash) }, attributes: ['id', 'orgId'], transaction });
    return row === null ? null : { agentId: row.id, orgId: row.orgId };
  });
}

export async function findHeartbeatCheckByHash(db: CoreDatabase, hash: Uint8Array): Promise<{ checkId: string; orgId: string } | null> {
  return db.lookup('hash', hash, async ({ models, transaction }) => {
    const row = await models.Check.findOne({ where: { heartbeatTokenHash: Buffer.from(hash) }, attributes: ['id', 'orgId'], transaction });
    return row === null ? null : { checkId: row.id, orgId: row.orgId };
  });
}
