// Where secrets are used, read from the configs of the checks. A check references a secret only as `{secret: name}` (contracts,
// check-config.ts), at any depth of its config (password, ca, auth, token, headers[*]). `used_by` is DERIVED from these references
// on every read, so it is right whoever wrote the check; the column secrets.used_by of DATA_MODEL is not read (T-033 report).
// Channels of the alerting module that name a secret (webhook `hmac_secret`, telegram `bot_token`) are uses too (T-177, T-370):
// `channelUses`, read when a value is written and before a rename, retype or deletion; they are not in `used_by` (check ids).
import type { TenantScope } from '@dozor/database/client';
import { type ApiModels, FoundationError } from '../../app/index.ts';
import { channelsNamingSecret, type SecretChannel } from '../alerting/store.ts';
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

/** How many of the channels that name a secret a refusal names (the message stays short; the rest is "and N more"). */
export const MAX_NAMED_CHANNELS = 5;
/** The longest channel name a refusal repeats; a longer stored one is cut. */
const MAX_SHOWN_CHANNEL_NAME = 100;

/** The channels that name a secret (T-177 webhooks, T-370 telegram bots): the first MAX_NAMED_CHANNELS by name, and the totals. */
export interface ChannelUses {
  readonly named: readonly SecretChannel[];
  /** Webhook channels that sign with the secret (`hmac_secret`). */
  readonly webhooks: number;
  /** Telegram channels whose company bot it is (`bot_token`). */
  readonly telegrams: number;
}

/**
 * The channels of the alerting module that name the secret of this name: webhook channels that sign with it (`hmac_secret: {secret}`,
 * T-310) and telegram channels whose company bot it is (`bot_token: {secret}`, INTERIM Q-11; counted since T-370). The channels API checks
 * every value when it saves the reference (webhookSecretProblem, the BotFather form); these counts make a value written later (create,
 * rotation, rename onto the name) pass the same rule, and keep a deletion, a rename or a new type from breaking the channel.
 */
export async function channelUses(tenant: Tenant, name: string): Promise<ChannelUses> {
  const found = await channelsNamingSecret(tenant, name, MAX_NAMED_CHANNELS);
  return { named: found.named, webhooks: channelCount(found.webhooks), telegrams: channelCount(found.telegrams) };
}

/** Whether any channel names the secret. */
export const channelsUse = (uses: ChannelUses): boolean => uses.webhooks + uses.telegrams > 0;

/** A count that is not a count (NaN, negative, fractional) would read as "no channel" and let any value through: fail closed. */
export function channelCount(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new FoundationError('the channels of a secret cannot be counted');
  return value;
}

const shownName = (name: string): string => (name.length > MAX_SHOWN_CHANNEL_NAME ? `${name.slice(0, MAX_SHOWN_CHANNEL_NAME)}…` : name);

/**
 * The sentence of a 409: the channels by their stored name and kind, and how many more there are. Never a config (a webhook URL, a chat
 * id) nor a value of the secret (a signing key, a bot token): only the labels the company gave its channels.
 */
export function channelsRefusal(uses: ChannelUses): string {
  const total = uses.webhooks + uses.telegrams;
  const names = uses.named.map((channel) => `"${shownName(channel.name)}" (${channel.type})`).join(', ');
  const more = total > uses.named.length ? ` and ${String(total - uses.named.length)} more` : '';
  return `notification channels use this secret: ${names}${more}; change them first`;
}
