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

function variants<S extends z.ZodRawShape>(m: Mode, shape: S) {
  return z.discriminatedUnion('type', [
    obj(m, { ...shape, type: z.literal('telegram'), config: TelegramConfig(m) }),
    obj(m, { ...shape, type: z.literal('email'), config: EmailConfig(m) }),
    obj(m, { ...shape, type: z.literal('webhook'), config: WebhookConfig(m) }),
    obj(m, { ...shape, type: z.literal('push'), config: PushConfig(m) }),
  ]);
}
/** The same variants for a change: `config` is optional, and when sent it replaces the whole config. */
function patchVariants<S extends z.ZodRawShape>(shape: S) {
  return z.discriminatedUnion('type', [
    obj('req', { ...shape, type: z.literal('telegram'), config: TelegramConfig('req').optional() }),
    obj('req', { ...shape, type: z.literal('email'), config: EmailConfig('req').optional() }),
    obj('req', { ...shape, type: z.literal('webhook'), config: WebhookConfig('req').optional() }),
    obj('req', { ...shape, type: z.literal('push'), config: PushConfig('req').optional() }),
  ]);
}

export const Channel = variants('res', { id: Uuid, name: Name, enabled: z.boolean(), created_at: Timestamp.optional() });
export const CreateChannelRequest = variants('req', { name: Name, enabled: z.boolean().default(true) });
/** `type` is required and cannot change. */
export const UpdateChannelRequest = patchVariants({ name: Name.optional(), enabled: z.boolean().optional() });

export const ChannelTestResult = z.object({ ok: z.boolean(), error: text(1000).nullable().optional() });

const IdParams = z.strictObject({ id: Uuid });

/** Notification channels */
export const channelsList = defineEndpoint({ ...NONE, id: 'channels.list', action: 'view', method: 'GET', path: '/api/v1/channels', auth: USER, response: list(Channel, 500), summary: 'Notification channels' });

/** Create a channel */
export const channelsCreate = defineEndpoint({ ...NONE, id: 'channels.create', action: 'integrations.manage', minRole: 'admin', method: 'POST', path: '/api/v1/channels', auth: USER, body: CreateChannelRequest, response: Channel, summary: 'Create a channel' });

/** Change a channel */
export const channelsUpdate = defineEndpoint({ ...NONE, id: 'channels.update', action: 'integrations.manage', minRole: 'admin', method: 'PATCH', path: '/api/v1/channels/{id}', auth: USER, params: IdParams, body: UpdateChannelRequest, response: Channel, summary: 'Change a channel' });

/** Send a test message */
export const channelsTest = defineEndpoint({ ...NONE, id: 'channels.test', action: 'integrations.manage', minRole: 'admin', audited: false, idempotent: false, method: 'POST', path: '/api/v1/channels/{id}/test', auth: USER, params: IdParams, response: ChannelTestResult, status: 200, summary: 'Send a test message' });

export const endpoints = [channelsList, channelsCreate, channelsUpdate, channelsTest] as const;
