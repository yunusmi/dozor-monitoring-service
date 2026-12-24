// The abuse flags of companies (abuse_flags, T-197): set and cleared by operators, read by the panel. A flag marks, it never blocks.
// The database lets an operator open a flag, and clear or reopen only a flag that is open or that this operator cleared (a flag another
// operator cleared stays theirs: 409 invalid_state).
import { type AbuseFlag, MAX_OPEN_FLAGS, type SignupFlag } from '@dozor/contracts/admin';
import { DbError } from '@dozor/database/client';
import type { z } from 'zod';
import { ApiError, type OperatorApiScope } from '../../app/index.ts';

type FlagRow = z.input<typeof AbuseFlag>;

interface StoredFlag {
  readonly orgId: string;
  readonly flag: SignupFlag;
  readonly createdAt: Date;
  readonly clearedAt: Date | null;
  readonly clearedBy: string | null;
}

export function flagRow(row: StoredFlag): FlagRow {
  return {
    org_id: row.orgId,
    flag: row.flag,
    created_at: row.createdAt.toISOString(),
    cleared_at: row.clearedAt?.toISOString() ?? null,
    cleared_by: row.clearedBy,
  };
}

/** A plain snapshot for the operator audit (never a model instance). */
export function flagSnapshot(row: StoredFlag): Record<string, unknown> {
  return { flag: row.flag, created_at: row.createdAt, cleared_at: row.clearedAt, cleared_by: row.clearedBy };
}

const ATTRIBUTES = ['orgId', 'flag', 'createdAt', 'clearedAt', 'clearedBy'] as const;

/** The open flags of the given companies, by company. */
export async function openFlagsOf(scope: OperatorApiScope, orgIds: readonly string[]): Promise<Map<string, SignupFlag[]>> {
  const out = new Map<string, SignupFlag[]>();
  if (orgIds.length === 0) return out;
  const rows = await scope.models.AbuseFlag.findAll({
    where: { orgId: [...orgIds], clearedAt: null },
    attributes: ['orgId', 'flag'],
    order: [['flag', 'ASC']],
    transaction: scope.transaction,
  });
  for (const row of rows) out.set(row.orgId, [...(out.get(row.orgId) ?? []), row.flag]);
  return out;
}

/** The open flags of all companies, newest first, at most MAX_OPEN_FLAGS; `truncated` when there are more. */
export async function listOpenFlags(scope: OperatorApiScope): Promise<{ readonly items: FlagRow[]; readonly truncated: boolean }> {
  const rows = await scope.models.AbuseFlag.findAll({
    where: { clearedAt: null },
    attributes: [...ATTRIBUTES],
    order: [
      ['createdAt', 'DESC'],
      ['orgId', 'ASC'],
      ['flag', 'ASC'],
    ],
    limit: MAX_OPEN_FLAGS + 1,
    transaction: scope.transaction,
  });
  return { items: rows.slice(0, MAX_OPEN_FLAGS).map(flagRow), truncated: rows.length > MAX_OPEN_FLAGS };
}

export async function flagsOfCompany(scope: OperatorApiScope, orgId: string): Promise<FlagRow[]> {
  const rows = await scope.models.AbuseFlag.findAll({ where: { orgId }, attributes: [...ATTRIBUTES], order: [['flag', 'ASC']], transaction: scope.transaction });
  return rows.map(flagRow);
}

async function readFlag(scope: OperatorApiScope, orgId: string, flag: SignupFlag): Promise<StoredFlag | null> {
  return scope.models.AbuseFlag.findOne({ where: { orgId, flag }, attributes: [...ATTRIBUTES], transaction: scope.transaction });
}

export interface FlagChange {
  readonly before: StoredFlag | null;
  readonly after: StoredFlag;
}

/**
 * Opens the flag: a new row, or a cleared one reopened (only one this operator cleared). An open flag stays as it is. A company that
 * does not exist is `not_found`; two operators opening the same flag at once: the second gets `conflict` and may repeat.
 */
export async function setFlag(scope: OperatorApiScope, orgId: string, flag: SignupFlag): Promise<FlagChange> {
  const before = await readFlag(scope, orgId, flag);
  if (before === null) {
    try {
      await scope.savepoint(() => scope.models.AbuseFlag.create({ orgId, flag }, { transaction: scope.transaction }));
    } catch (error) {
      if (error instanceof DbError && error.code === 'foreign_key_violation') throw new ApiError('not_found', 'no such company');
      throw error;
    }
  } else if (before.clearedAt !== null) {
    const [changed] = await scope.models.AbuseFlag.update(
      { clearedAt: null, clearedBy: null },
      { where: { orgId, flag, clearedBy: scope.operatorId }, transaction: scope.transaction },
    );
    if (changed !== 1) throw new ApiError('invalid_state', 'the flag was cleared by another operator');
  }
  const after = await readFlag(scope, orgId, flag);
  if (after === null) throw new ApiError('conflict', 'the flag changed meanwhile, try again');
  return { before, after };
}

/** Clears an open flag in the name of this operator; a flag that is not open is `not_found`. */
export async function clearFlag(scope: OperatorApiScope, orgId: string, flag: SignupFlag, now: Date): Promise<FlagChange> {
  const before = await readFlag(scope, orgId, flag);
  if (before?.clearedAt !== null) throw new ApiError('not_found', 'no open flag of this kind');
  const [changed] = await scope.models.AbuseFlag.update(
    { clearedAt: now, clearedBy: scope.operatorId },
    { where: { orgId, flag, clearedAt: null }, transaction: scope.transaction },
  );
  if (changed !== 1) throw new ApiError('conflict', 'the flag changed meanwhile, try again');
  const after = await readFlag(scope, orgId, flag);
  if (after === null) throw new ApiError('conflict', 'the flag changed meanwhile, try again');
  return { before, after };
}
