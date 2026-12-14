// The push of a channel test (T-333, payload.ts): read in ONE transaction of the company by the push sender (push/sender.ts), sent after
// its commit like any other push. What is checked at send time, each a cancellation (no attempt counted, nothing sent):
//   - the channel still exists and is still a push channel           -> otherwise `channel_gone`
//   - the person who asked is still a member of the company           -> otherwise `recipient_gone`
//   - that person has an iOS or Android device                         -> otherwise `no_device`
// No action token (nothing to act on), no incident; the text is fixed, in the language of the person (DECISIONS T-264: a person
// recipient whose users.locale is exactly `en` reads English, anything else Russian). The push expires after CHANNEL_TEST_TTL_MS.
// Nothing is logged here; the sender logs ids, platforms and reason codes only.
import type { Query } from '../core/rows.ts';
import type { PushContent } from '../push/payload.ts';
import type { ChannelTest } from './payload.ts';

/** PARAMETER (not in the spec): a test push older than this is not shown (apns-expiration, android.ttl). */
export const CHANNEL_TEST_TTL_MS = 10 * 60_000;

/** The event of a test push (contracts PushData has no event; the FCM data message and the app show the alert text only). */
export const CHANNEL_TEST_EVENT = 'channel_test';

export const CHANNEL_TEST_TEXTS = Object.freeze({
  ru: Object.freeze({ title: 'Dozor: тест', body: 'Тестовое уведомление канала push. Если вы его видите, push работает.' }),
  en: Object.freeze({ title: 'Dozor: test', body: 'A test notification of the push channel. If you see it, push works.' }),
});

/** What the sender needs to send a test push to the devices it reaches (`D` is its device row). */
export interface ChannelTestDevices<D> {
  /** Every iOS and Android device of the person (push/sender.ts loadDevices). */
  load(query: Query, userId: string): Promise<readonly D[]>;
  /** Whether this instance has the provider of the device. */
  reachable(device: D): boolean;
}

export type ChannelTestPush<D> =
  | {
      readonly status: 'send';
      readonly userId: string;
      readonly devices: readonly D[];
      readonly content: PushContent;
      readonly expiresAtMs: number;
      readonly nowMs: number;
      readonly problems: readonly string[];
    }
  | { readonly status: 'cancel'; readonly reason: string }
  | { readonly status: 'retry'; readonly reason: string };

/** The content of a test push for a person of `locale`. */
export function channelTestContent(userId: string, locale: unknown): PushContent {
  const texts = locale === 'en' ? CHANNEL_TEST_TEXTS.en : CHANNEL_TEST_TEXTS.ru;
  return {
    event: CHANNEL_TEST_EVENT,
    severity: 'warning',
    alertTitle: texts.title,
    alertBody: texts.body,
    incident: null,
    actionToken: null,
    // T-314: the person who asked, so the app of another account on the same phone refuses it (T-317)
    recipient: userId,
  };
}

/** Everything of a test push, read in the transaction of the sender. */
export async function prepareChannelTestPush<D>(query: Query, orgId: string, test: ChannelTest, devices: ChannelTestDevices<D>): Promise<ChannelTestPush<D>> {
  const channel = await query('SELECT type FROM notification_channels WHERE org_id = $1 AND id = $2', [orgId, test.channelId]);
  if (channel[0]?.['type'] !== 'push') return { status: 'cancel', reason: 'channel_gone' };
  const member = await query('SELECT u.locale FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.user_id = $2', [orgId, test.userId]);
  const row = member[0];
  if (row === undefined) return { status: 'cancel', reason: 'recipient_gone' };
  const found = await devices.load(query, test.userId);
  if (found.length === 0) return { status: 'cancel', reason: 'no_device' };
  const reachable = found.filter((device) => devices.reachable(device));
  // as push/sender.ts: another instance may have the provider of these devices
  if (reachable.length === 0) return { status: 'retry', reason: 'push.no_provider_for_devices' };
  const now = await query('SELECT now() AS now');
  const at: unknown = now[0]?.['now'];
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) throw new Error('the database gave no time');
  const nowMs = at.getTime();
  return {
    status: 'send',
    userId: test.userId,
    devices: reachable,
    content: channelTestContent(test.userId, row['locale']),
    expiresAtMs: nowMs + CHANNEL_TEST_TTL_MS,
    nowMs,
    problems: [],
  };
}
