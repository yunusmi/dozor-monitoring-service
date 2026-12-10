// Where secrets are used, read from the configs of the checks. A check references a secret only as `{secret: name}` (contracts,
// check-config.ts), at any depth of its config (password, ca, auth, token, headers[*]). `used_by` is DERIVED from these references
// on every read, so it is right whoever wrote the check; the column secrets.used_by of DATA_MODEL is not read (T-033 report).
import type { TenantScope } from '@dozor/database/client';
import { type ApiModels, FoundationError } from '../../app/index.ts';
import { webhookChannelsSigningWith } from '../alerting/store.ts';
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
 * Webhook channels that sign with the secret of this name (`hmac_secret: {secret}` of a channel config; the alerting module, T-310).
 * The channels API checks every value with webhookSecretProblem when it saves the reference; this count makes a value written later
 * (create, rotation, rename onto the name) pass the same rule, and keeps a deletion, a rename or a new type from breaking the channel.
 */
export async function webhookUses(tenant: Tenant, name: string): Promise<number> {
  return channelCount(await webhookChannelsSigningWith(tenant, name));
}

/** A count that is not a count (NaN, negative, fractional) would read as "no channel" and let any value through: fail closed. */
export function channelCount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new FoundationError('the webhook channels of a secret cannot be counted');
  return value;
}
