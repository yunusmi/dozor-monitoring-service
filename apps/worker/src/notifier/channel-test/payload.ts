// Payload of a channel test (T-333): an outbox row of kind `notify` and source `channel_test`, written by the API in the transaction of
// `POST /channels/{id}/test` of a push channel (apps/api/src/modules/alerting/channel-test.ts `queuePushTest`, `pushTestPayload`; the API
// test pins both shapes):
//
//   {v: 1, source: 'channel_test', channel: 'push', channelId, userId}
//
// `userId` is the person who asked for the test: a push channel has no address, so the test goes to that person's own phones and to
// nobody else. Ids only: the devices, the language and the membership are read when the row is sent, so a person who left the company,
// a channel deleted or changed to another type meanwhile gets nothing. A row that does not match fails at once (never retried, never
// logged). This module imports nothing of core/payload.ts, which reads it (no import cycle).
import { z } from 'zod';

export const CHANNEL_TEST_SOURCE = 'channel_test';
/** The outbox kind of a test row (a push goes in a row of kind notify, like every channel but the webhook). */
export const CHANNEL_TEST_KIND = 'notify';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Channels a test goes through the worker: push only (Telegram and email tests are sent by the API itself). */
export const CHANNEL_TEST_CHANNELS = ['push'] as const;

export const ChannelTestSchema = z.strictObject({
  v: z.literal(1),
  source: z.literal(CHANNEL_TEST_SOURCE),
  channel: z.enum(CHANNEL_TEST_CHANNELS),
  channelId: z.string().regex(UUID),
  userId: z.string().regex(UUID),
});
export type ChannelTest = z.infer<typeof ChannelTestSchema>;

export interface ChannelTestMessage {
  readonly kind: 'channel_test';
  readonly payload: ChannelTest;
}

/** The message of a test row, or null when kind and payload are not one (anything else fails closed). */
export function readChannelTest(kind: string, payload: unknown): ChannelTestMessage | null {
  if (kind !== CHANNEL_TEST_KIND) return null;
  const parsed = ChannelTestSchema.safeParse(payload);
  return parsed.success ? { kind: 'channel_test', payload: parsed.data } : null;
}
