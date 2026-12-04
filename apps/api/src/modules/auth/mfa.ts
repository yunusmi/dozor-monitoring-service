// The second factor: TOTP (RFC 6238) and one-time backup codes, both checked with @dozor/crypto and USED by compare-and-set in the
// database (the contracts in the headers of totp.ts and backup-codes.ts), and the MFA ticket that carries the first factor from
// login (or an OAuth callback) to /auth/mfa.
//
// The ticket is stateful and single use: `v1.<user id>.<remember 0|1>.<43 random base62>` (256 bits), stored as a row of email_codes
// with purpose 'login' (a pending sign-in; one live row per person, a new login replaces it) whose code_mac is the SHA-256 of the
// whole ticket in the v1 form `v1.mfa-ticket.<base64url>`. The flags are part of the hashed text, so they cannot be changed. There is
// no table of its own for tickets yet (request for packages/database: an `mfa_tickets` table or an email_codes purpose 'mfa').
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { issueBackupCodes, matchBackupCode, MAX_BACKUP_CODES } from '@dozor/crypto/backup-codes';
import type { Keyring } from '@dozor/crypto/keyring';
import { verifyTotp } from '@dozor/crypto/totp';
import type { UserScope } from '@dozor/database/client';
import type { ApiModels } from '../../app/index.ts';
import { AUTH_LIMITS, TOTP } from './settings.ts';

const TICKET = /^v1\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([01])\.([0-9A-Za-z]{43})$/;
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const TICKET_KEY_ID = 'mfa-ticket';

// Sequelize operators are `Symbol.for` names (T-145 re-exports Op for modules; the API has no direct dependency on sequelize).
export const op = { or: Symbol.for('or'), lt: Symbol.for('lt'), gt: Symbol.for('gt'), ne: Symbol.for('ne') } as const;

function randomBase62(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      // 248 = 4 * 62: no bias.
      if (byte < 248 && out.length < length) out += BASE62.charAt(byte % 62);
    }
  }
  return out;
}

function ticketMac(ticket: string): string {
  return `v1.${TICKET_KEY_ID}.${createHash('sha256').update(ticket).digest('base64url')}`;
}

export interface TicketClaims {
  readonly userId: string;
  readonly remember: boolean;
}

/** Form only, without the database. A non-null result is NOT a proof. */
export function readTicket(ticket: string): TicketClaims | null {
  const match = TICKET.exec(ticket);
  if (match === null) return null;
  return { userId: match[1] ?? '', remember: match[2] === '1' };
}

export async function issueTicket(scope: UserScope<ApiModels>, email: string, remember: boolean, now: Date): Promise<string> {
  const { models, transaction, userId } = scope;
  const ticket = `v1.${userId.toLowerCase()}.${remember ? '1' : '0'}.${randomBase62(43)}`;
  await models.EmailCode.update({ consumedAt: now }, { where: { userId, purpose: 'login', consumedAt: null }, transaction });
  await models.EmailCode.create(
    { userId, purpose: 'login', email, codeMac: ticketMac(ticket), expiresAt: new Date(now.getTime() + AUTH_LIMITS.mfaTicketMs) },
    { transaction },
  );
  return ticket;
}

/** The live ticket row of this person if `ticket` is it, else null (wrong, used, replaced or expired: one answer). */
export async function findTicket(scope: UserScope<ApiModels>, ticket: string, now: Date): Promise<string | null> {
  const { models, transaction, userId } = scope;
  const row = await models.EmailCode.findOne({ where: { userId, purpose: 'login', consumedAt: null }, attributes: ['id', 'codeMac', 'expiresAt'], transaction });
  if (row === null) return null;
  const expected = Buffer.from(row.codeMac);
  const given = Buffer.from(ticketMac(ticket));
  if (expected.length !== given.length || !timingSafeEqual(expected, given) || now >= row.expiresAt) return null;
  return row.id;
}

/** Uses the ticket up; false when a concurrent request was first. */
export async function consumeTicket(scope: UserScope<ApiModels>, ticketId: string, now: Date): Promise<boolean> {
  const { models, transaction, userId } = scope;
  const [count] = await models.EmailCode.update({ consumedAt: now }, { where: { id: ticketId, userId, purpose: 'login', consumedAt: null }, transaction });
  return count === 1;
}

/** The step a TOTP code matches after `lastStep`, or null. Pure: no row is read or locked. */
export function checkTotpCode(keyring: Keyring, userId: string, envelope: Buffer, lastStep: string | null, code: string, now: Date): number | null {
  const result = verifyTotp(
    keyring,
    { userId, digits: TOTP.digits, periodSeconds: TOTP.periodSeconds, window: TOTP.window, nowMs: now.getTime(), lastStep: lastStep === null ? null : Number(lastStep) },
    envelope,
    code,
  );
  return result.ok ? result.step : null;
}

/** Stores the accepted step by compare-and-set (`totp_last_step` only grows): false when a concurrent request used it or a later one. */
export async function storeTotpStep(scope: UserScope<ApiModels>, step: number): Promise<boolean> {
  const { models, transaction, userId } = scope;
  const [count] = await models.UserCredential.update(
    { totpLastStep: String(step) },
    { where: { userId, [op.or]: [{ totpLastStep: null }, { totpLastStep: { [op.lt]: step } }] }, transaction },
  );
  return count === 1;
}

/**
 * A TOTP code against the stored secret; on a match the step is stored by compare-and-set, so a code works once even with two
 * requests at the same time. False for a wrong, replayed or raced code.
 */
export async function useTotpCode(scope: UserScope<ApiModels>, keyring: Keyring, envelope: Buffer, lastStep: string | null, code: string, now: Date): Promise<boolean> {
  const step = checkTotpCode(keyring, scope.userId, envelope, lastStep, code, now);
  return step !== null && (await storeTotpStep(scope, step));
}

/** The id of the unused backup code `code` matches, or null. Reads without a lock. */
export async function matchBackupRow(scope: UserScope<ApiModels>, keyring: Keyring, code: string): Promise<string | null> {
  const { models, transaction, userId } = scope;
  const rows = await models.BackupCode.findAll({ where: { userId, usedAt: null }, attributes: ['id', 'codeHash'], order: [['id', 'ASC']], limit: MAX_BACKUP_CODES, transaction });
  const index = matchBackupCode(keyring, userId, code, rows.map((row) => row.codeHash));
  return index === null ? null : (rows[index]?.id ?? null);
}

/** `used_at` by compare-and-set: false when a concurrent request used (or a new set deleted) the row first. */
export async function markBackupUsed(scope: UserScope<ApiModels>, rowId: string, now: Date): Promise<boolean> {
  const { models, transaction, userId } = scope;
  const [count] = await models.BackupCode.update({ usedAt: now }, { where: { id: rowId, userId, usedAt: null }, transaction });
  return count === 1;
}

/** A backup code: matched against the unused codes, then `used_at` by compare-and-set. False for a wrong or raced code. */
export async function useBackupCode(scope: UserScope<ApiModels>, keyring: Keyring, code: string, now: Date): Promise<boolean> {
  const rowId = await matchBackupRow(scope, keyring, code);
  return rowId !== null && (await markBackupUsed(scope, rowId, now));
}

/**
 * A new set of backup codes replaces the old one. The caller holds `SELECT ... FOR NO KEY UPDATE` on the user_credentials row of the person
 * (T-009 review m3): two regenerations at once run one after the other, so there are never more than one set of unused codes.
 */
export async function replaceBackupCodes(scope: UserScope<ApiModels>, keyring: Keyring): Promise<string[]> {
  const { models, transaction, userId } = scope;
  const issued = issueBackupCodes(keyring, { userId, count: AUTH_LIMITS.backupCodes });
  await models.BackupCode.destroy({ where: { userId }, transaction });
  await models.BackupCode.bulkCreate(issued.stored.map((codeHash) => ({ userId, codeHash })), { transaction });
  return issued.codes.map((code) => code.expose());
}

/** The credentials row of the person, FOR NO KEY UPDATE (serialises changes of the second factor; compatible with the FOR KEY SHARE of FK inserts). */
export function lockCredentials(scope: UserScope<ApiModels>) {
  const { models, transaction, userId } = scope;
  return models.UserCredential.findOne({ where: { userId }, transaction, lock: transaction.LOCK.NO_KEY_UPDATE });
}
