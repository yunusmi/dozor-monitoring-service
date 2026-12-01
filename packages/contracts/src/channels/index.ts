import { z } from 'zod';
import { Email, NONE, Name, SecretRef, Timestamp, USER, Uuid, defineEndpoint, list, obj, text, Url, type Mode } from '../common/index.ts';

// Channel config per type. Secrets (bot token, HMAC key) are references, never values.
const secretRef = (m: Mode) => obj(m, { secret: SecretRef.shape.secret });

export const TelegramConfig = (m: Mode) =>
  obj(m, {
    chat_id: text(64, 1),
    topic_id: z.int().min(1).max(2_147_483_647).optional(),
    /** Open question Q-11: one Dozor bot or a bot per company. */
    bot_token: secretRef(m).optional(),
  });
export const EmailConfig = (m: Mode) => obj(m, { addresses: z.array(Email).min(1).max(20) });
export const WebhookConfig = (m: Mode) => obj(m, { url: Url, hmac_secret: secretRef(m).optional() });
export const PushConfig = (m: Mode) => obj(m, {});

const cfg = <C extends z.ZodType>(config: C, optional: boolean): C | z.ZodOptional<C> => (optional ? config.optional() : config);

function variants<S extends z.ZodRawShape>(m: Mode, shape: S, optionalConfig = false) {
  return z.discriminatedUnion('type', [
    obj(m, { ...shape, type: z.literal('telegram'), config: cfg(TelegramConfig(m), optionalConfig) }),
    obj(m, { ...shape, type: z.literal('email'), config: cfg(EmailConfig(m), optionalConfig) }),
    obj(m, { ...shape, type: z.literal('webhook'), config: cfg(WebhookConfig(m), optionalConfig) }),
    obj(m, { ...shape, type: z.literal('push'), config: cfg(PushConfig(m), optionalConfig) }),
  ]);
}

export const Channel = variants('res', { id: Uuid, name: Name, enabled: z.boolean(), created_at: Timestamp.optional() });
export const CreateChannelRequest = variants('req', { name: Name, enabled: z.boolean().default(true) });
/** `type` is required and cannot change; a sent `config` replaces the whole config. */
export const UpdateChannelRequest = variants('req', { name: Name.optional(), enabled: z.boolean().optional() }, true);

export const ChannelTestResult = z.object({ ok: z.boolean(), error: text(1000).nullable().optional() });

const IdParams = z.strictObject({ id: Uuid });

export const endpoints = [
  defineEndpoint({ ...NONE, id: 'channels.list', method: 'GET', path: '/api/v1/channels', auth: USER, response: list(Channel, 500), summary: 'Notification channels' }),
  defineEndpoint({ ...NONE, id: 'channels.create', method: 'POST', path: '/api/v1/channels', auth: USER, body: CreateChannelRequest, response: Channel, summary: 'Create a channel' }),
  defineEndpoint({ ...NONE, id: 'channels.update', method: 'PATCH', path: '/api/v1/channels/{id}', auth: USER, params: IdParams, body: UpdateChannelRequest, response: Channel, summary: 'Change a channel' }),
  defineEndpoint({ ...NONE, id: 'channels.test', method: 'POST', path: '/api/v1/channels/{id}/test', auth: USER, params: IdParams, response: ChannelTestResult, status: 200, summary: 'Send a test message' }),
] as const;
