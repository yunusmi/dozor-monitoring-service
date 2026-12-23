// Push deliveries (T-054): one row is one push contact of one member; the push goes to every iOS and Android device of that member.
//
// 1. In ONE transaction of the company (dozor_app): the contact (verified, of type push), the membership (FOR KEY SHARE, after the
//    company row FOR KEY SHARE: the token row references both; the member's users.locale is read with it), the devices, the incident and the texts. When the push asks for action
//    (an incident that is not resolved, any event but recovery) a one-time ACTION TOKEN is made (`dz_ack_`, 256 random bits), and only
//    its SHA-256 is stored in ack_tokens, bound to the incident and the member, valid for ACK_TOKEN_TTL_MS, actions ACK, ESCALATE, SNOOZE.
//    The API (apps/api/src/modules/push) takes it once, for that incident only. Every attempt makes a token of its own.
//    Beside the token goes the escalation level of the page (T-312, payload.ts pageLevel), read in the same transaction from the fan-out
//    message of the delivery and the outbox after it; when it is not known exactly, none is sent (the app reads the incident instead).
// 2. After the commit: one request per device, in parallel (apns.ts, fcm.ts). No transaction waits for Apple or Google.
// 3. A device the provider calls invalid (APNs 410, FCM UNREGISTERED; never BadDeviceToken) is removed in a scope of the member
//    (app.user_id: the `self` policy of devices), only while it still holds the token that was refused.
// 4. The outcome of the row: sent when one device took it; otherwise retry when one device may take it later; otherwise failed.
//    No device at all: cancelled (nothing to send to). No provider here for any device of the member: retry (another instance may). The devices that took it are not sent to again: a sent row is never retried.
//
// Notices (T-340: swap notices, digests, shift reminders, SLO burn alerts; source notice) go to the devices of the contact's member the
// same way, without an action token (nothing to act on) and with the plain built-in text of notifier/oncall texts.ts in the member's
// language; they expire after NOTICE_TTL_MS like a recovery.
//
// Channel tests (T-333, source channel_test) go to the devices of the person who asked for the test, with the fixed text of
// ../channel-test/push.ts in their language, no action token, expiring after CHANNEL_TEST_TTL_MS; the channel and the membership are
// read again here (one gone: cancelled).
//
// Logged: ids, platforms and reason codes. Never a device token, an action token, a key or a text of the message.
import { N5_VARIABLES, renderTemplate } from '@dozor/core/notify';
import { issueToken } from '@dozor/crypto/tokens';
import { uuidv7 } from '@dozor/database/client';
import type { Logger } from '../../logger.ts';
import { prepareChannelTestPush } from '../channel-test/push.ts';
import type { DeliveryOutcome, MessageHandler, TakenRow } from '../core/consumer.ts';
import { LAST_FAILURE_COLUMNS, LAST_FAILURE_JOINS, type LastFailure, lastFailureOf, loadContact, loadRoundPlace, loadTemplate } from '../core/load.ts';
import { MAX_VALUE_LENGTH, SCOPE_TIMEOUT_MS } from '../core/params.ts';
import { type Delivery, type Notice, readMessage, type Target } from '../core/payload.ts';
import { builtInText, type MessageFacts, normaliseTemplate, subjectOf, templateContext } from '../core/render.ts';
import type { Query } from '../core/rows.ts';
import { noticeTexts } from '../oncall/texts.ts';
import type { ApnsClient } from './apns.ts';
import type { FcmClient } from './fcm.ts';
import { apnsMessage, fcmMessage, type PageOrigin, pageLevel, type PushContent, type PushIncident } from './payload.ts';
import type { ProviderResult } from './provider.ts';

/**
 * INTERIM (T-054, no product number yet): an action token works this long. Long enough to wake up and press a button of a page, short
 * enough that an old notification on a lock screen acts on nothing. The push expires with it (apns-expiration, android.ttl).
 */
export const ACK_TOKEN_TTL_MS = 30 * 60_000;
/** A push without actions (recovery, round_invalid) is not delivered later than this. */
export const NOTICE_TTL_MS = 60 * 60_000;
export const ACK_TOKEN_ACTIONS = ['ACK', 'ESCALATE', 'SNOOZE'] as const;
/** At most this many devices of one member get one push (the newest registrations first). */
export const MAX_DEVICES = 20;
/** UTF-8 bytes of a rendered push template (core renderTemplate `limit` of the push channel). */
export const PUSH_BODY_LIMIT = 2_000;

/** What the push sender needs of an AppDatabase (dozor_app): a scope of a company, also as one of its members (`userId`). */
export interface PushTenantRunner {
  tenant<T>(orgId: string, options: { readonly timeoutMs?: number; readonly userId?: string }, fn: (scope: { readonly query: Query }) => Promise<T>): Promise<T>;
}

export interface PushOptions {
  readonly app: PushTenantRunner;
  readonly logger: Logger;
  /** null: no APNs credentials (iOS devices are skipped). */
  readonly apns: Pick<ApnsClient, 'send'> | null;
  /** null: no FCM credentials (Android devices are skipped). */
  readonly fcm: Pick<FcmClient, 'send'> | null;
  /** Issues the action token; tests pass a fixed one. */
  readonly issue?: () => { readonly token: string; readonly hash: Buffer };
}

export interface DeviceRow {
  readonly id: string;
  readonly platform: 'ios' | 'android';
  readonly pushToken: string;
  readonly criticalAllowed: boolean;
}

interface Ready {
  readonly status: 'send';
  readonly userId: string;
  readonly devices: readonly DeviceRow[];
  readonly content: PushContent;
  /** apns-expiration / android.ttl: the expiry of the token, or NOTICE_TTL_MS for a push without one. */
  readonly expiresAtMs: number;
  readonly nowMs: number;
  readonly problems: readonly string[];
}

type Prepared =
  | Ready
  | { readonly status: 'cancel'; readonly reason: string }
  | { readonly status: 'fail'; readonly reason: string }
  | { readonly status: 'retry'; readonly reason: string };

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const ms = (value: unknown): number | null => (value instanceof Date && Number.isFinite(value.getTime()) ? value.getTime() : null);

function defaultIssue(): { token: string; hash: Buffer } {
  const issued = issueToken('ack');
  return { token: issued.token.expose(), hash: issued.hash };
}

/** The outcome of the row from the results of its devices (in the order of the devices). */
export function combine(results: readonly ProviderResult[]): DeliveryOutcome {
  if (results.length === 0) return { kind: 'cancelled', reason: 'no_device' };
  if (results.some((result) => result.kind === 'sent')) return { kind: 'sent' };
  const retries = results.filter((result): result is Extract<ProviderResult, { kind: 'retry' }> => result.kind === 'retry');
  const first = retries[0];
  if (first !== undefined) {
    const after = retries.flatMap((result) => (result.retryAfterMs === undefined ? [] : [result.retryAfterMs]));
    // the earliest device that may take it decides; one without a wish retries on the backoff of the outbox
    return after.length === retries.length ? { kind: 'retry', reason: first.reason, retryAfterMs: Math.min(...after) } : { kind: 'retry', reason: first.reason };
  }
  const failed = results.find((result) => result.kind === 'failed');
  if (failed !== undefined) return { kind: 'failed', reason: failed.reason };
  return { kind: 'failed', reason: 'push.devices_invalid' };
}

export class PushSender implements MessageHandler {
  readonly #o: PushOptions;

  constructor(options: PushOptions) {
    if (options.apns === null && options.fcm === null) throw new RangeError('a push sender needs APNs or FCM');
    this.#o = options;
  }

  async handle(row: TakenRow, signal: AbortSignal): Promise<DeliveryOutcome> {
    const { message } = row;
    // `push` joins the delivery channels of core/payload.ts with the composition of T-054 (see README.md here).
    const channel: string = message.kind === 'delivery' || message.kind === 'notice' || message.kind === 'channel_test' ? message.payload.channel : '';
    if ((message.kind !== 'delivery' && message.kind !== 'notice' && message.kind !== 'channel_test') || channel !== 'push') return { kind: 'failed', reason: 'not_a_push' };
    const where = { orgId: row.orgId, outboxId: row.id };
    const payload = message.payload;
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }): Promise<Prepared> => {
      if (payload.source === 'channel_test') return prepareChannelTestPush(query, row.orgId, payload, { load: loadDevices, reachable: (device) => this.#reaches(device) });
      return payload.source === 'notice' ? this.#prepareNotice(query, row.orgId, payload) : this.#prepare(query, row.orgId, payload);
    });
    if (prepared.status === 'cancel') return { kind: 'cancelled', reason: prepared.reason };
    if (prepared.status === 'fail') return { kind: 'failed', reason: prepared.reason };
    if (prepared.status === 'retry') return { kind: 'retry', reason: prepared.reason };
    if (prepared.problems.length > 0) this.#o.logger.warn('notifier.render_problems', { ...where, problems: prepared.problems });
    // T-415: every page names the company of its delivery (the tenant of the row), whoever built its content (also a channel test).
    const ready: Ready = { ...prepared, content: { ...prepared.content, orgId: row.orgId } };
    const results = await Promise.all(ready.devices.map((device) => this.#sendOne(device, ready, signal)));
    for (const [index, result] of results.entries()) {
      const device = prepared.devices[index];
      if (device === undefined || result.kind === 'sent') continue;
      const fields = { ...where, deviceId: device.id, platform: device.platform, result: result.kind, reason: result.reason };
      this.#o.logger.warn('notifier.push_device_failed', fields);
      if (result.kind === 'device_invalid') await this.#remove(row.orgId, prepared.userId, device, where, result.reason);
    }
    return combine(results);
  }

  async #sendOne(device: DeviceRow, ready: Ready, signal: AbortSignal): Promise<ProviderResult> {
    const collapse = ready.content.incident?.id ?? null;
    if (device.platform === 'ios') {
      if (this.#o.apns === null) return { kind: 'failed', reason: 'push.apns_off' };
      return this.#o.apns.send(device.pushToken, apnsMessage(ready.content, device.criticalAllowed), { expiresAtMs: ready.expiresAtMs, collapseId: collapse }, signal);
    }
    if (this.#o.fcm === null) return { kind: 'failed', reason: 'push.fcm_off' };
    return this.#o.fcm.send(device.pushToken, fcmMessage(ready.content), { ttlMs: Math.max(0, ready.expiresAtMs - ready.nowMs), collapseKey: collapse }, signal);
  }

  /** The device the provider refused for good, while it still holds that token (a new registration since is kept). */
  async #remove(orgId: string, userId: string, device: DeviceRow, where: Readonly<Record<string, unknown>>, reason: string): Promise<void> {
    try {
      const removed = await this.#o.app.tenant(orgId, { timeoutMs: SCOPE_TIMEOUT_MS, userId }, ({ query }) =>
        query('DELETE FROM devices WHERE user_id = $1 AND id = $2 AND push_token = $3 RETURNING id', [userId, device.id, device.pushToken]),
      );
      this.#o.logger.info('notifier.push_device_removed', { ...where, deviceId: device.id, platform: device.platform, reason, removed: removed.length });
    } catch (error) {
      this.#o.logger.error('notifier.push_device_remove_failed', error, { ...where, deviceId: device.id });
    }
  }

  /** Whether this instance has the provider of the device. */
  #reaches(device: DeviceRow): boolean {
    return device.platform === 'ios' ? this.#o.apns !== null : this.#o.fcm !== null;
  }

  /** The member of a push contact, their language and their devices this instance can reach, or why there is nothing to send. */
  async #devices(
    query: Query,
    orgId: string,
    target: Target,
  ): Promise<{ readonly userId: string; readonly locale: string | null; readonly reachable: readonly DeviceRow[] } | Exclude<Prepared, Ready>> {
    // A company channel of type push has no address; pushes go to the devices of members.
    if (target.type !== 'contact') return { status: 'fail', reason: 'push.channel_target' };
    const contact = await loadContact(query, target.userId, target.contactId);
    if (contact === null || contact.type !== 'push' || contact.verifiedAtMs === null) return { status: 'cancel', reason: 'recipient_gone' };
    await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
    // The membership the token row references, share-locked; its users.locale comes with it (T-326: no statement of its own, the same
    // rule as core/load.ts loadUserLocale). Only the membership is locked; the user row is only read.
    const member = await query(
      `SELECT m.user_id, u.locale FROM memberships m LEFT JOIN users u ON u.id = m.user_id
        WHERE m.org_id = $1 AND m.user_id = $2 FOR KEY SHARE OF m`,
      [orgId, target.userId],
    );
    const found = member[0];
    if (found === undefined) return { status: 'cancel', reason: 'recipient_gone' };
    const locale = typeof found['locale'] === 'string' ? found['locale'] : null;
    const devices = await loadDevices(query, target.userId);
    if (devices.length === 0) return { status: 'cancel', reason: 'no_device' };
    const reachable = devices.filter((device) => this.#reaches(device));
    // This instance lacks the provider of every device of the member (APNs only, FCM only): another instance with other credentials
    // may have it, so the row is retried (bounded by its attempts and its expiry), no token is made. Instances may differ in providers.
    if (reachable.length === 0) return { status: 'retry', reason: 'push.no_provider_for_devices' };
    return { userId: target.userId, locale, reachable };
  }

  /** A notice: the built-in text in the member's language, no action token, no incident. */
  async #prepareNotice(query: Query, orgId: string, notice: Notice): Promise<Prepared> {
    const found = await this.#devices(query, orgId, notice.target);
    if ('status' in found) return found;
    const now = await databaseNow(query);
    const texts = await noticeTexts(query, orgId, notice);
    if (texts.status === 'cancel') return texts;
    const content: PushContent = {
      event: texts.event,
      severity: texts.severity,
      alertTitle: texts.subject,
      alertBody: texts.body,
      incident: null,
      actionToken: null,
      // T-314: the person paged, so the app of another account on the same phone refuses the page (T-317).
      recipient: found.userId,
    };
    return { status: 'send', userId: found.userId, devices: found.reachable, content, expiresAtMs: now + NOTICE_TTL_MS, nowMs: now, problems: [] };
  }

  async #prepare(query: Query, orgId: string, delivery: Delivery): Promise<Prepared> {
    const { subject } = delivery;
    const found = await this.#devices(query, orgId, delivery.target);
    if ('status' in found) return found;
    const { userId, locale, reachable } = found;
    const now = await databaseNow(query);
    const timeZone = await orgTimeZone(query, orgId);
    let facts: MessageFacts;
    let incident: PushIncidentRow | null = null;
    if (subject.type === 'incident') {
      incident = await loadPushIncident(query, orgId, subject.incidentId);
      if (incident === null) return { status: 'cancel', reason: 'incident_gone' };
      if (delivery.cancelOnAck && incident.status !== 'triggered') return { status: 'cancel', reason: `incident_${incident.status}` };
      facts = {
        event: delivery.event,
        incidentNumber: Number.isSafeInteger(incident.number) ? incident.number : null,
        title: incident.title,
        severity: incident.severity,
        envName: incident.envName,
        serviceName: incident.serviceName,
        startedAtMs: incident.startedAtMs,
        timeZone,
        locale,
        // T-431: {{check.error}}, read with the incident
        checkError: incident.checkError,
        checkKind: incident.checkKind,
      };
    } else {
      const place = await loadRoundPlace(query, orgId, subject.checkId, subject.envId);
      facts = {
        event: 'round_invalid',
        incidentNumber: null,
        title: place.serviceName ?? '',
        severity: 'critical',
        envName: place.envName,
        serviceName: place.serviceName,
        startedAtMs: subject.roundAt,
        timeZone,
        locale,
      };
    }
    const builtIn = delivery.event === 'round_invalid' || delivery.event === 'escalation_invalid';
    const texts = pushTexts(facts, builtIn ? null : await loadTemplate(query, orgId, delivery.event, 'push'));
    let token: string | null = null;
    let level: number | null = null;
    let expiresAtMs = now + NOTICE_TTL_MS;
    // Something to act on: an incident that is not resolved, and not the message of its recovery.
    if (incident !== null && incident.status !== 'resolved' && delivery.event !== 'recovery') {
      const issued = (this.#o.issue ?? defaultIssue)();
      const rows = await query(
        `INSERT INTO ack_tokens (org_id, id, incident_id, user_id, token_hash, actions, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::text[], now() + $7::float8 * interval '1 millisecond') RETURNING expires_at`,
        [orgId, uuidv7(), incident.id, userId, issued.hash, [...ACK_TOKEN_ACTIONS], ACK_TOKEN_TTL_MS],
      );
      token = issued.token;
      expiresAtMs = ms(rows[0]?.['expires_at']) ?? now + ACK_TOKEN_TTL_MS;
      // T-312: the level of this page travels with its token (the app's expect_level); read in this transaction, with the token. The
      // incident row was read before the outbox: an escalation committed in between is seen by the outbox read, so no level is sent.
      level = pageLevel(await loadPageOrigin(query, orgId, delivery), incident.currentLevel);
    }
    const content: PushContent = {
      event: delivery.event,
      severity: incident?.severity ?? facts.severity,
      alertTitle: texts.title,
      alertBody: texts.body,
      incident:
        incident === null
          ? null
          : {
              id: incident.id,
              number: incident.number,
              severity: incident.severity,
              title: incident.title,
              envId: incident.envId,
              escalateAtMs: incident.escalateAtMs,
              escalationLevel: level,
            },
      actionToken: token,
      // T-314: the person paged, so the app of another account on the same phone refuses the page and its token (T-317).
      recipient: userId,
    };
    return { status: 'send', userId, devices: reachable, content, expiresAtMs, nowMs: now, problems: texts.problems };
  }
}

/** Title and body of the alert: the subject of the message and the built-in lines below it, or the tenant's push template. */
export function pushTexts(facts: MessageFacts, template: string | null): { readonly title: string; readonly body: string; readonly problems: readonly string[] } {
  const title = subjectOf(facts);
  const body = builtInText(facts).split('\n').slice(1).join('\n');
  if (template === null) return { title, body, problems: [] };
  const result = renderTemplate(normaliseTemplate(template), templateContext(facts), {
    channel: 'push',
    variables: N5_VARIABLES,
    timeZone: facts.timeZone,
    limit: PUSH_BODY_LIMIT,
    maxValueLength: MAX_VALUE_LENGTH,
  });
  if (!result.ok) return { title, body, problems: ['notifier.template_unrenderable', ...result.errors.map((e) => e.code)] };
  return { title, body: result.text, problems: result.problems.map((p) => p.code) };
}

async function databaseNow(query: Query): Promise<number> {
  const rows = await query('SELECT now() AS now');
  const now = ms(rows[0]?.['now']);
  if (now === null) throw new Error('the database gave no time');
  return now;
}

async function orgTimeZone(query: Query, orgId: string): Promise<string> {
  const rows = await query('SELECT timezone FROM orgs WHERE id = $1', [orgId]);
  const zone = rows[0]?.['timezone'];
  return typeof zone === 'string' ? zone : 'UTC';
}

/** The iOS and Android devices of a member (web push is not a channel yet), newest registrations first. */
export async function loadDevices(query: Query, userId: string): Promise<DeviceRow[]> {
  const rows = await query(
    `SELECT id, platform, push_token, critical_allowed FROM devices
      WHERE user_id = $1 AND platform IN ('ios', 'android') ORDER BY created_at DESC, id DESC LIMIT $2`,
    [userId, MAX_DEVICES],
  );
  return rows.flatMap((row): DeviceRow[] => {
    const platform = row['platform'];
    const token = row['push_token'];
    if ((platform !== 'ios' && platform !== 'android') || typeof token !== 'string' || token === '') return [];
    return [{ id: str(row['id']), platform, pushToken: token, criticalAllowed: row['critical_allowed'] === true }];
  });
}

/**
 * The incident as a push needs it: core/load.ts loadIncident (its last failure for {{check.error}} among it, T-431) plus the escalation
 * time (iOS Live Activity) and level.
 */
export interface PushIncidentRow extends PushIncident, LastFailure {
  readonly status: string;
  readonly envName: string;
  readonly serviceName: string | null;
  readonly startedAtMs: number | null;
  /** The stored escalation_level now, as read (pageLevel accepts only a whole number >= 0); not necessarily the level of the page. */
  readonly currentLevel: unknown;
}

/**
 * Where the page came from (pageLevel): the fan-out message of the delivery (its parent outbox row) and whether an escalation message of
 * the same incident was written after it. null when the parent is gone, unreadable or about another incident or audience: no level then.
 * Only `escalation` messages of the incident are looked for, from the parent on, by the key of the outbox (org_id, id).
 */
export async function loadPageOrigin(query: Query, orgId: string, delivery: Delivery): Promise<PageOrigin | null> {
  const { subject } = delivery;
  if (subject.type !== 'incident') return null;
  const rows = await query('SELECT kind, payload FROM outbox WHERE org_id = $1 AND id = $2', [orgId, delivery.parent]);
  const row = rows[0];
  if (row === undefined) return null;
  const message = readMessage(str(row['kind']), row['payload']);
  if (message?.kind !== 'incident' || message.payload.incidentId !== subject.incidentId || message.payload.audience !== subject.audience) return null;
  const { audience, index } = message.payload;
  if (audience === 'escalation' && index !== undefined) return { audience, index, steppedSince: false };
  const later = await query(
    `SELECT 1 FROM outbox
      WHERE org_id = $1 AND id > $2 AND kind = 'notify' AND payload->>'source' = 'incident' AND payload->>'incidentId' = $3
        AND payload->>'audience' = 'escalation'
      LIMIT 1`,
    [orgId, delivery.parent, subject.incidentId],
  );
  return { audience, index: index ?? null, steppedSince: later.length > 0 };
}

export async function loadPushIncident(query: Query, orgId: string, incidentId: string): Promise<PushIncidentRow | null> {
  const rows = await query(
    `SELECT i.id, i.number, i.title, i.status, i.severity, i.env_id, i.started_at, i.escalate_at, i.escalation_level,
            e.name AS env_name, s.name AS service_name, ${LAST_FAILURE_COLUMNS}
       FROM incidents i
       JOIN environments e ON e.org_id = i.org_id AND e.id = i.env_id
       LEFT JOIN services s ON s.org_id = i.org_id AND s.id = i.root_service_id
       ${LAST_FAILURE_JOINS}
      WHERE i.org_id = $1 AND i.id = $2`,
    [orgId, incidentId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return {
    ...lastFailureOf(row),
    id: str(row['id']),
    number: Number(row['number']),
    title: str(row['title']),
    status: str(row['status']),
    severity: row['severity'] === 'critical' ? 'critical' : 'warning',
    envId: str(row['env_id']),
    envName: str(row['env_name']),
    serviceName: typeof row['service_name'] === 'string' ? row['service_name'] : null,
    startedAtMs: ms(row['started_at']),
    escalateAtMs: ms(row['escalate_at']),
    currentLevel: row['escalation_level'],
  };
}
