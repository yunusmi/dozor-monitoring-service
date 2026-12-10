// How stored rights become the values core/config works with. There `envScope` null means "no limit" and [] means "nothing", so a missing
// column, an outer join without a match or an empty aggregate must never turn into null. The database therefore stores a marker
// (`scope_kind`), and this file is the only place that produces null, only for the marker 'all'.
import type { Scope } from '../../client/index.ts';
import { StoredAccessError } from '../../client/stored-access-error.ts';
import type { CoreModels } from './index.ts';
import { ROLES, type SCOPE_KINDS } from './values.ts';

export { StoredAccessError };
export type EnvScope = readonly string[] | null;

/** Stored to core. Anything but exactly ('all', []) or ('list', [ids]) throws: no access is better than too much. */
export function toEnvScope(stored: { readonly scopeKind: unknown; readonly envScope: unknown }): EnvScope {
  const list: unknown = stored.envScope;
  if (!Array.isArray(list) || !list.every((id) => typeof id === 'string' && id !== '')) throw new StoredAccessError();
  if (stored.scopeKind === 'all' && list.length === 0) return null;
  if (stored.scopeKind === 'list') return list.map(String);
  throw new StoredAccessError();
}

/** Core to stored. `undefined` is not "everything": the type and the check refuse it. */
export function fromEnvScope(scope: EnvScope): { scopeKind: (typeof SCOPE_KINDS)[number]; envScope: string[] } {
  if (scope === null) return { scopeKind: 'all', envScope: [] };
  if (scope === undefined || typeof scope === 'string') throw new StoredAccessError();
  return { scopeKind: 'list', envScope: [...scope] };
}

/** `none` only for reading. A transaction that writes because of a right reads that right with a lock, so it cannot be taken meanwhile. */
export type RowLock = 'none' | 'share' | 'update';
type ModelScope = Pick<Scope<CoreModels>, 'models' | 'transaction'>;

const lockOf = (scope: ModelScope, lock: RowLock) =>
  lock === 'none' ? {} : { lock: lock === 'share' ? scope.transaction.LOCK.SHARE : scope.transaction.LOCK.UPDATE };

export interface StoredMember {
  readonly userId: string;
  readonly role: (typeof ROLES)[number];
  readonly envScope: EnvScope;
  readonly teams: readonly string[];
}

/** The member (also the inviter or the creator of a token) in the company of the scope; null when there is none. */
export async function loadMember(scope: ModelScope, userId: string, lock: RowLock): Promise<StoredMember | null> {
  const row = await scope.models.Membership.findOne({ where: { userId }, transaction: scope.transaction, ...lockOf(scope, lock) });
  if (row === null) return null;
  if (!ROLES.includes(row.role)) throw new StoredAccessError();
  return { userId: row.userId, role: row.role, envScope: toEnvScope(row), teams: row.teams };
}

/**
 * A stored scope without the environments that were deleted or archived since (Q-65, T-177: an archived one grants nothing, and the
 * env-refs trigger of 0003-95 refuses it as a new element). `null` stays null and a list stays a list, also an empty one: it can only
 * become narrower. Whether an invite that lost an environment is still accepted is the decision of the caller (Q-62).
 */
export async function intersectEnvScope(scope: ModelScope, envScope: EnvScope, lock: RowLock): Promise<EnvScope> {
  if (envScope === null || envScope.length === 0) return envScope;
  const rows = await scope.models.Environment.findAll({
    where: { id: [...envScope], archivedAt: null },
    attributes: ['id'],
    transaction: scope.transaction,
    ...lockOf(scope, lock),
  });
  const existing = new Set(rows.map((row) => row.id));
  return envScope.filter((id) => existing.has(id.toLowerCase()));
}

/** Environments of a service, disabled ones included. Always a list, [] for an unknown service. */
export async function loadServiceEnvIds(scope: ModelScope, serviceId: string, lock: RowLock): Promise<readonly string[]> {
  const rows = await scope.models.ServiceEnv.findAll({
    where: { serviceId },
    attributes: ['envId'],
    order: [['envId', 'ASC']],
    transaction: scope.transaction,
    ...lockOf(scope, lock),
  });
  return rows.map((row) => row.envId);
}
