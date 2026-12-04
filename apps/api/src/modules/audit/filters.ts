// The filters of GET /orgs/{org}/audit as a Sequelize `where`. They run inside the tenant scope of the request: the policy of
// audit_log shows the rows of this company only, the filters narrow that further and can never widen it.
import { isUuidShaped } from '@dozor/contracts/common';
import { ApiError, type WherePart } from '../../app/index.ts';

// Sequelize 6 operators are registered symbols (lib/operators.js); the API has no sequelize dependency of its own (see pagination.ts).
const OR = Symbol.for('or');
const GTE = Symbol.for('gte');
const LTE = Symbol.for('lte');

export interface AuditFilters {
  /** User or token id of the actor. */
  readonly actor?: string | undefined;
  /** Object type (`api_token`) or object id, exact. */
  readonly object?: string | undefined;
  readonly env?: string | undefined;
  /** Inclusive bounds, ISO times. */
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

export function auditWhere(filters: AuditFilters): WherePart {
  const where: Record<string | symbol, unknown> = {};
  if (filters.actor !== undefined) where['actorId'] = filters.actor.toLowerCase();
  if (filters.env !== undefined) where['envId'] = filters.env.toLowerCase();
  if (filters.object !== undefined) {
    // Ids are stored in lower case: a uuid in another case is the same object.
    const id = isUuidShaped(filters.object) ? filters.object.toLowerCase() : filters.object;
    where[OR] = [{ objectType: filters.object }, { objectId: id }];
  }
  const from = filters.from === undefined ? undefined : new Date(filters.from);
  const to = filters.to === undefined ? undefined : new Date(filters.to);
  if (from !== undefined && to !== undefined && from.getTime() > to.getTime()) {
    throw new ApiError('validation_failed', 'from is after to', { field: 'query.from' });
  }
  if (from !== undefined || to !== undefined) {
    const at: Record<symbol, Date> = {};
    if (from !== undefined) at[GTE] = from;
    if (to !== undefined) at[LTE] = to;
    where['at'] = at;
  }
  return where;
}
