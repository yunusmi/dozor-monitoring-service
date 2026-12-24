import { z } from 'zod';
import { Email, NONE, Name, NotificationEvent, NoContent, SecretRef, Timestamp, USER, Uuid, defineEndpoint, list, obj, text, Url, type Mode } from '../common/index.ts';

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

/**
 * Deliveries by their state, counted over the window of `ChannelDeliveryStats` (G3 "Надёжная доставка"): `queued` waits to be sent
 * now (pending), `expired` was dropped unsent (older than the expiry, or its target went), `errors` failed for good.
 */
export const DeliveryCounts = z.object({ queued: z.int().min(0), expired: z.int().min(0), errors: z.int().min(0) });
export const ChannelDeliveryCounts = z.object({ channel_id: Uuid, ...DeliveryCounts.shape });
/**
 * The delivery counters of the company (T-345). `totals` counts every delivery of the window (company channels and the personal
 * contacts of members); `channels` has one entry per channel of the company (zeros included). `truncated`: the server reads a bounded
 * number of the newest outbox rows and the window held more, so every number is a lower bound.
 */
export const ChannelDeliveryStats = z.object({
  window_hours: z.int().min(1).max(168),
  since: Timestamp,
  truncated: z.boolean(),
  totals: DeliveryCounts,
  channels: list(ChannelDeliveryCounts, 500),
});

/** The test of every enabled channel at once (the G3 header button): one result per tested channel, in the order of the list. */
export const ChannelTestAllResult = z.object({
  results: list(z.object({ channel_id: Uuid, ...ChannelTestResult.shape }), 500),
  /** Enabled channels over the server's cap of one call, not tested (the first ones of the list are). */
  not_tested: z.int().min(0),
});

/** Notification channels */
export const channelsList = defineEndpoint({ ...NONE, id: 'channels.list', action: 'view', method: 'GET', path: '/api/v1/channels', auth: USER, response: list(Channel, 500), summary: 'Notification channels' });

/** Create a channel */
export const channelsCreate = defineEndpoint({ ...NONE, id: 'channels.create', action: 'integrations.manage', minRole: 'admin', method: 'POST', path: '/api/v1/channels', auth: USER, body: CreateChannelRequest, response: Channel, summary: 'Create a channel' });

/** Change a channel */
export const channelsUpdate = defineEndpoint({ ...NONE, id: 'channels.update', action: 'integrations.manage', minRole: 'admin', method: 'PATCH', path: '/api/v1/channels/{id}', auth: USER, params: IdParams, body: UpdateChannelRequest, response: Channel, summary: 'Change a channel' });

/** Send a test message */
export const channelsTest = defineEndpoint({ ...NONE, id: 'channels.test', action: 'integrations.manage', minRole: 'admin', audited: false, idempotent: false, method: 'POST', path: '/api/v1/channels/{id}/test', auth: USER, params: IdParams, query: z.strictObject({ event: NotificationEvent.optional() }), response: ChannelTestResult, status: 200, summary: 'Send a test message' });

/** Delivery counters of the last 24 hours, per channel and in total (T-345) */
export const channelsDeliveryStats = defineEndpoint({ ...NONE, id: 'channels.deliveryStats', action: 'view', method: 'GET', path: '/api/v1/channels/delivery-stats', auth: USER, response: ChannelDeliveryStats, summary: 'Delivery counters of the channels' });

/**
 * Delete a channel (T-345). Its routes go with it (foreign key ON DELETE CASCADE); a channel an escalation policy still names is
 * refused with 409 `conflict` naming the policies (INTERIM, apps/api alerting channels-store.ts CHANNEL_DELETE).
 */
export const channelsDelete = defineEndpoint({ ...NONE, id: 'channels.delete', action: 'integrations.manage', minRole: 'admin', method: 'DELETE', path: '/api/v1/channels/{id}', auth: USER, params: IdParams, response: NoContent, status: 204, summary: 'Delete a channel' });

/** Send a test message to every enabled channel (T-345): the same rate limits as one test, a cap of channels per call */
export const channelsTestAll = defineEndpoint({ ...NONE, id: 'channels.testAll', action: 'integrations.manage', minRole: 'admin', audited: false, idempotent: false, method: 'POST', path: '/api/v1/channels/test', auth: USER, response: ChannelTestAllResult, status: 200, summary: 'Send a test message to every channel' });

export const endpoints = [channelsList, channelsCreate, channelsUpdate, channelsTest, channelsDeliveryStats, channelsDelete, channelsTestAll] as const;
