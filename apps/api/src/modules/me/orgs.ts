// GET /me/orgs (T-374, Q-46): the companies of the signed-in person with role, env_scope and the environments they reach. Read in the
// account scope (app.user_id, no app.org_id): the policies `own_read` of memberships, orgs and environments show only the rows of the
// person's own memberships, so a company the person is not (or no longer) in never appears. The environments of a limited member are
// cut to the scope here as well (defence in depth), archived ones are left out in SQL.
import type { MeOrgsResponse } from '@dozor/contracts/me';
import { MAX_ME_ORGS } from '@dozor/contracts/me';
import type { Row, UserScope } from '@dozor/database/client';
import { ROLES, StoredAccessError, toEnvScope } from '@dozor/database/models/core';
import type { ApiModels } from '../../app/index.ts';

type Answer = ReturnType<typeof MeOrgsResponse.parse>;
type Company = Answer['items'][number];

export interface EnvironmentRow {
  readonly orgId: string;
  readonly id: string;
  readonly key: string;
  readonly name: string;
}

const text = (value: unknown): string => {
  if (typeof value !== 'string' || value === '') throw new StoredAccessError();
  return value;
};

const isRole = (value: string): value is Company['role'] => ROLES.some((role) => role === value);

/**
 * The answer from the rows of the two statements. `memberships`: one row per company (org_id, name, slug, timezone, role, scope_kind,
 * env_scope), in the order of the answer. A stored value the answer cannot carry (an unknown role, a malformed scope) is a
 * StoredAccessError: the request fails, it never widens or guesses the rights. `truncated`: the person is in more companies than these. `env_scope` is the stored list without the ids of
 * environments that are gone or archived (as intersectEnvScope of the pipeline), so it is never wider than what the member reaches.
 */
export function companiesOf(memberships: readonly Row[], environments: readonly EnvironmentRow[], truncated = false): Answer {
  const byCompany = new Map<string, EnvironmentRow[]>();
  for (const env of environments) {
    const orgId = env.orgId.toLowerCase();
    const list = byCompany.get(orgId) ?? [];
    list.push(env);
    byCompany.set(orgId, list);
  }
  const items = memberships.map((row): Company => {
    const id = text(row['org_id']).toLowerCase();
    const role = text(row['role']);
    if (!isRole(role)) throw new StoredAccessError();
    const scope = toEnvScope({ scopeKind: row['scope_kind'], envScope: row['env_scope'] });
    const own = byCompany.get(id) ?? [];
    const allowed = scope === null ? null : new Set(scope.map((envId) => envId.toLowerCase()));
    const reached = allowed === null ? own : own.filter((env) => allowed.has(env.id.toLowerCase()));
    const present = new Set(own.map((env) => env.id.toLowerCase()));
    return {
      id,
      name: text(row['name']),
      slug: text(row['slug']),
      timezone: text(row['timezone']),
      role,
      env_scope: scope === null ? null : scope.filter((envId) => present.has(envId.toLowerCase())).map((envId) => envId.toLowerCase()),
      environments: reached.map((env) => ({ id: env.id.toLowerCase(), key: env.key, name: env.name })),
    };
  });
  return { items, truncated };
}

/** The rows of the answer out of at most MAX_ME_ORGS + 1 read: the first MAX_ME_ORGS, and whether there were more. */
export function firstCompanies(rows: readonly Row[]): { memberships: readonly Row[]; truncated: boolean } {
  const truncated = rows.length > MAX_ME_ORGS;
  return { memberships: truncated ? rows.slice(0, MAX_ME_ORGS) : rows, truncated };
}

/**
 * The two statements of the route, in the account scope of the request. Companies by name, then id; at most MAX_ME_ORGS (an open
 * limit, reported with T-374): one row more is read to tell `truncated`. The environments of those companies only, not archived, in
 * the order of creation.
 */
export async function loadCompanies(scope: UserScope<ApiModels>): Promise<Answer> {
  const rows = await scope.query(
    `SELECT m.org_id, o.name, o.slug, o.timezone, m.role, m.scope_kind, m.env_scope
       FROM memberships m JOIN orgs o ON o.id = m.org_id
      WHERE m.user_id = $1
      ORDER BY o.name, o.id
      LIMIT $2`,
    [scope.userId, MAX_ME_ORGS + 1],
  );
  const { memberships, truncated } = firstCompanies(rows);
  const ids = memberships.map((row) => text(row['org_id']).toLowerCase());
  if (ids.length === 0) return { items: [], truncated };
  const environments = await scope.models.Environment.findAll({
    where: { orgId: ids, archivedAt: null },
    attributes: ['orgId', 'id', 'key', 'name'],
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
    transaction: scope.transaction,
  });
  return companiesOf(
    memberships,
    environments.map((env) => ({ orgId: env.orgId, id: env.id, key: env.key, name: env.name })),
    truncated,
  );
}
