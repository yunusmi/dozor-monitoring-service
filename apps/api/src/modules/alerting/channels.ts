// Notification channels (G4, API.md): the answer of a stored row, the audit snapshot, and the secrets a config names. A secret of a
// channel is a reference `{secret: name}` (contracts), never a value: `hmac_secret` of a webhook, `bot_token` of a company Telegram
// bot (INTERIM Q-11). A reference is checked when it is saved:
//  - the secret exists in the company and has a value (a reference that could never be used is refused);
//  - its type is a credential (`password` or `token`): never a CA bundle or a login pair;
//  - `hmac_secret`: EVERY stored value passes webhookSecretProblem of @dozor/crypto (16..256 bytes of text), because the worker signs
//    with the value of the environment of the incident (its own, else the default one) and refuses to send unsigned (T-052).
// A value that cannot be decrypted cannot be judged and is refused too. Values never leave this file.
import { can } from '@dozor/core/config';
import { webhookSecretProblem } from '@dozor/crypto/hmac';
import { ApiError, type Member } from '../../app/index.ts';
import { withoutChatProof } from '../telegram/chat-proof.ts';
import { BOT_TOKEN } from './telegram.ts';
import type { AlertingStore, ChannelRecord, ReferencedSecret, Tenant } from './store.ts';

/** The contract lists at most 500 channels (`list(Channel, 500)`): a company has at most that many. */
export const MAX_CHANNELS = 500;
/** The types of secret a channel may name. PARAMETER (not in the spec): credentials of one line only. */
export const CHANNEL_SECRET_TYPES: readonly string[] = ['password', 'token'];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The action that changes a channel (endpoint-table: channels.create, channels.update, channels.test). Who has it sees the whole config. */
export const CHANNELS_MANAGE = 'integrations.manage' as const;

/**
 * Whether the caller reads webhook URLs whole: a member of the company who may manage channels (`can` of core RBAC on the member read
 * in the transaction of the request). Anyone who is not a member (an API token, any other principal) never does.
 */
export const revealsUrls = (member: Member | null): boolean => member !== null && can(member, CHANNELS_MANAGE);

/** The schemes whose host a masked URL shows; anything else (ftp:, ws:, a custom one) shows nothing of itself. */
const MASKED_SCHEMES: readonly string[] = ['http:', 'https:'];
/** The longest DNS name (RFC 1035); a longer host is not a name a webhook can have and is not echoed. */
const MAX_SHOWN_HOSTNAME = 253;

/** What a URL shows to a caller who may not manage channels: scheme and host, the path and query (the bearer token of a webhook) cut. */
export function maskedUrl(value: string): string {
  try {
    const parsed = new URL(value);
    // `host` has no user info (nor the password); only http(s) shows it: an ftp://token@host/ or a scheme of its own shows nothing,
    // and so does a URL without a host (`mailto:`, `data:`) or one whose host is longer than a DNS name
    if (!MASKED_SCHEMES.includes(parsed.protocol) || parsed.hostname === '' || parsed.hostname.length > MAX_SHOWN_HOSTNAME) return '…';
    return `${parsed.protocol}//${parsed.host}/…`;
  } catch {
    return '…';
  }
}

/**
 * The answer of the contract (`Channel`). A stored config that is not an object answers `{}` rather than failing the list. A webhook URL
 * is a bearer credential (Slack, Discord, Teams): unless `reveal` (the caller may manage channels) it is reduced to scheme and host.
 * ONLY `config.url` is masked: the other members (chat id, addresses, the NAMES of secret references, never their values) are answered
 * as stored to every caller who may view channels (README "Channels", personal data of the config: open).
 */
export function channelAnswer(row: ChannelRecord, reveal: boolean): Record<string, unknown> {
  // the proof of the chat of a channel on the shared Telegram bot (T-372) is the server's: a hash, never answered
  const config = isRecord(row.config) ? withoutChatProof(row.config) : {};
  const url = config['url'];
  const shown = reveal || typeof url !== 'string' ? config : { ...config, url: maskedUrl(url) };
  return { id: row.id, name: row.name, type: row.type, enabled: row.enabled, config: shown, created_at: row.createdAt.toISOString() };
}

/**
 * What the audit log keeps of a channel. Only the parts that are not addresses: the webhook URL may carry a token in its path, chat ids
 * and e-mail addresses are personal data. The names of the referenced secrets are kept (a name is not a value).
 */
export function channelAudit(row: Pick<ChannelRecord, 'id' | 'name' | 'type' | 'enabled' | 'config'>): Record<string, unknown> {
  const config = isRecord(row.config) ? row.config : {};
  const refs = Object.fromEntries(secretRefsOf(config).map((ref) => [ref.field, ref.name]));
  return { id: row.id, name: row.name, type: row.type, enabled: row.enabled, secret_refs: refs, config_keys: Object.keys(config).sort() };
}

export interface ChannelSecretRef {
  readonly field: 'hmac_secret' | 'bot_token';
  readonly name: string;
  readonly path: string;
}

/** The references of a config as the contract parsed it: `hmac_secret` and `bot_token` at the top level, nowhere else. */
export function secretRefsOf(config: unknown): ChannelSecretRef[] {
  if (!isRecord(config)) return [];
  const out: ChannelSecretRef[] = [];
  for (const field of ['hmac_secret', 'bot_token'] as const) {
    const ref = config[field];
    const name = isRecord(ref) ? ref['secret'] : undefined;
    if (typeof name === 'string') out.push({ field, name, path: `body.config.${field}.secret` });
  }
  return out;
}

/**
 * Locks and checks the secrets a config names (see the top of this file). Returns them by name. The lock (FOR SHARE) makes a secret
 * PATCH or DELETE wait for this transaction; it then counts this channel among the users of the secret (usage.ts channelUses of the secrets
 * module: webhook `hmac_secret` and telegram `bot_token`, T-177, T-370).
 */
export async function assertSecretsUsable(store: AlertingStore, t: Tenant, config: unknown): Promise<Map<string, ReferencedSecret>> {
  const refs = secretRefsOf(config);
  const secrets = await store.lockSecrets(
    t,
    refs.map((r) => r.name),
  );
  for (const ref of refs) {
    const secret = secrets.get(ref.name);
    if (secret === undefined) throw new ApiError('validation_failed', 'no secret of this name', { field: ref.path });
    if (!CHANNEL_SECRET_TYPES.includes(secret.type)) throw new ApiError('validation_failed', `this field takes a secret of the type ${CHANNEL_SECRET_TYPES.join(' or ')}`, { field: ref.path });
    if (secret.valueEnvIds.length === 0) throw new ApiError('validation_failed', 'the secret has no value', { field: ref.path });
    if (ref.field === 'bot_token') {
      await assertBotTokensUsable(store, t, secret, ref.path);
      continue;
    }
    const values = await store.readSecretValues(t, secret.id, secret.valueEnvIds);
    for (const place of secret.valueEnvIds) {
      const value = values.get(place) ?? null;
      if (value === null) throw new ApiError('validation_failed', 'a stored value of this secret cannot be read', { field: ref.path });
      if (webhookSecretProblem(value.expose()) !== null) {
        throw new ApiError('validation_failed', 'a webhook signs with this secret: every value needs 16..256 bytes of text', { field: ref.path });
      }
    }
  }
  return secrets;
}

/** Every stored value of a bot token secret has the BotFather form: otherwise setWebhook fails after the commit and nobody learns why. */
async function assertBotTokensUsable(store: AlertingStore, t: Tenant, secret: ReferencedSecret, field: string): Promise<void> {
  const values = await store.readSecretValues(t, secret.id, secret.valueEnvIds);
  for (const place of secret.valueEnvIds) {
    const value = values.get(place) ?? null;
    if (value === null) throw new ApiError('validation_failed', 'a stored value of this secret cannot be read', { field });
    if (!BOT_TOKEN.test(value.expose())) throw new ApiError('validation_failed', 'a bot token has the form 123456:ABC... (BotFather): every value of this secret must', { field });
  }
}

/** The value a test signs or sends with: the default value, else that of the first environment by id (a test has no environment). */
export function testPlace(secret: ReferencedSecret): string | null | undefined {
  if (secret.valueEnvIds.includes(null)) return null;
  return [...secret.valueEnvIds].filter((id): id is string => id !== null).sort()[0];
}
