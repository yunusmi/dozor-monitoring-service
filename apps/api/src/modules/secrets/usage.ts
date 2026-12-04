// Where secrets are used, read from the configs of the checks. A check references a secret only as `{secret: name}` (contracts,
// check-config.ts), at any depth of its config (password, ca, auth, token, headers[*]). `used_by` is DERIVED from these references
// on every read, so it is right whoever wrote the check; the column secrets.used_by of DATA_MODEL is not read (T-033 report).
import type { TenantScope } from '@dozor/database/client';
import type { ApiModels } from '../../app/index.ts';
import type { CheckUse } from './access.ts';
import type { HeaderUse } from './values.ts';

type Tenant = TenantScope<ApiModels>;

// Aliases without a column list (`AS ref`, not `AS ref(v)`): the statement guard reads `name(` as a call of a function.
// `lax $.**.secret`: every member named "secret" at any depth (arrays included); lax mode may report one twice, so DISTINCT.
// The environments of the service are all its rows of service_envs, also the switched off ones (core/config: never null).
const USES_SQL = `
  SELECT DISTINCT ref #>> '{}' AS name, c.id::text AS check_id, c.env_ids::text[] AS env_ids,
    coalesce((SELECT array_agg(se.env_id::text) FROM service_envs se WHERE se.org_id = c.org_id AND se.service_id = c.service_id), '{}') AS service_env_ids
  FROM checks c CROSS JOIN LATERAL jsonb_path_query(c.config, 'lax $.**.secret') AS ref
  WHERE c.org_id = $1 AND jsonb_typeof(ref) = 'string'`;

const stringList = (value: unknown): string[] | null => (Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null);

/** The checks that reference each secret name (all names of the company, or one). */
export async function checkUses(tenant: Tenant, name?: string): Promise<Map<string, CheckUse[]>> {
  const rows =
    name === undefined
      ? await tenant.query(USES_SQL, [tenant.orgId])
      : await tenant.query(`${USES_SQL} AND ref = to_jsonb($2::text)`, [tenant.orgId, name]);
  const uses = new Map<string, CheckUse[]>();
  for (const row of rows) {
    const refName = row['name'];
    const checkId = row['check_id'];
    const serviceEnvIds = stringList(row['service_env_ids']);
    if (typeof refName !== 'string' || typeof checkId !== 'string' || serviceEnvIds === null) continue;
    const list = uses.get(refName) ?? [];
    list.push({ checkId, envIds: stringList(row['env_ids']), serviceEnvIds });
    uses.set(refName, list);
  }
  return uses;
}

/** The headers of HTTP checks that send the secret of this name, with their prefixes. */
export async function headerUses(tenant: Tenant, name: string): Promise<HeaderUse[]> {
  const rows = await tenant.query(
    `SELECT c.id::text AS check_id, coalesce(h.value ->> 'prefix', '') AS prefix
     FROM checks c CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c.config -> 'headers') = 'array' THEN c.config -> 'headers' ELSE '[]'::jsonb END) AS h
     WHERE c.org_id = $1 AND c.kind = 'http' AND h.value ->> 'secret' = $2`,
    [tenant.orgId, name],
  );
  return rows.flatMap((row) => {
    const checkId = row['check_id'];
    const prefix = row['prefix'];
    return typeof checkId === 'string' && typeof prefix === 'string' ? [{ checkId, prefix }] : [];
  });
}

/**
 * Webhook channels that sign with the secret of this name (`hmac_secret: {secret}` of a channel config). There is no table of
 * notification channels yet (DATA_MODEL notification_channels): until the channels task adds it, nothing signs with a secret and the
 * answer is 0. REQUEST (T-033 report): the channels API calls webhookSecretProblem when it saves the reference, and this function
 * counts the channels, so that a replaced value is checked too.
 */
export function webhookUses(tenant: Tenant, name: string): Promise<number> {
  void tenant;
  void name;
  return Promise.resolve(0);
}
