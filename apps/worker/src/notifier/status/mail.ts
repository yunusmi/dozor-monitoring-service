// The mail to one subscriber of a status page (T-271): one row, one address, one mail. Everything is read again in one transaction of
// the company when the row is taken, and the mail is sent after it (no transaction waits for SMTP):
//   - the subscriber must still be an email subscriber of the page, confirmed and not stopped: otherwise nothing is sent (cancelled);
//   - the page must still take subscriptions; the update must still be on the page; the window must still start when it was announced
//     and must not be over (a moved window is announced again by the sweep, under a new group);
//   - every mail carries the lasting unsubscribe link of the subscriber (links.ts; its hash is stored first, T-270) and the address of
//     the page.
// Every reason not to send is the same `recipient_gone` or `subject_gone` in the log, with keys only: the log never tells an address,
// nor whether an address is subscribed. Outcomes of the mailer as for every mail (email/email.ts mailOutcome): temporary -> retry,
// permanent -> failed, unknown -> failed (never retried automatically, logged by the consumer as notifier.delivery_unknown).
import type { Mailer } from '@dozor/mailer/mailer';
import type { Logger } from '../../logger.ts';
import type { DeliveryOutcome, StatusHandler, TakenStatusRow } from '../core/consumer.ts';
import { SCOPE_TIMEOUT_MS } from '../core/params.ts';
import type { Query, TenantRunner } from '../core/rows.ts';
import { mailOutcome, messageIdOf } from '../email/email.ts';
import { KEEP_UNSUBSCRIBE_HASH, pageUrl, type StatusLinks, UNSUBSCRIBE_HASHES, unsubscribeLink, unsubscribeUrl } from './links.ts';
import type { StatusDelivery } from './payload.ts';
import { isUpdateState, maintenanceTexts, type PageFacts, type StatusTexts, updateTexts } from './render.ts';

export type { StatusLinks } from './links.ts';

export interface StatusMailOptions {
  readonly app: TenantRunner;
  readonly mailer: Pick<Mailer, 'send'>;
  readonly logger: Logger;
  readonly links: StatusLinks;
  /** Domain of the Message-IDs, as for every mail of the notifier (NOTIFIER_MESSAGE_ID_DOMAIN). */
  readonly messageIdDomain: string;
}

type Prepared = { readonly status: 'send'; readonly to: string; readonly texts: StatusTexts } | { readonly status: 'cancel'; readonly reason: 'recipient_gone' | 'subject_gone' };

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const time = (value: unknown): number | null => (value instanceof Date && Number.isFinite(value.getTime()) ? value.getTime() : null);

/**
 * The unsubscribe token of the subscriber, its hash kept in unsubscribe_links (KEEP_UNSUBSCRIBE_HASH, the statements of the API: written
 * unless it is there, the newest UNSUBSCRIBE_HASHES kept). It runs in the transaction of #prepare, which commits before the mail is
 * sent, so the API can check every link that leaves. Two workers or a retry write it once (ON CONFLICT DO NOTHING on the key).
 */
async function keptUnsubscribeToken(query: Query, keys: readonly Buffer[], orgId: string, delivery: StatusDelivery): Promise<string> {
  const link = unsubscribeLink(keys, orgId, delivery.pageId, delivery.subscriberId);
  const [insert, prune] = KEEP_UNSUBSCRIBE_HASH;
  await query(insert, [orgId, delivery.subscriberId, link.hash]);
  await query(prune, [orgId, delivery.subscriberId, link.hash, UNSUBSCRIBE_HASHES]);
  return link.token;
}

async function orgTimeZone(query: Query, orgId: string): Promise<string> {
  const [row] = await query('SELECT timezone FROM orgs WHERE id = $1', [orgId]);
  return text(row?.['timezone']) ?? 'UTC';
}

export class StatusMailSender implements StatusHandler {
  readonly #o: StatusMailOptions;

  constructor(options: StatusMailOptions) {
    if (options.links.keys.length === 0) throw new RangeError('the status mail needs a link key');
    this.#o = options;
  }

  async handle(row: TakenStatusRow, signal: AbortSignal): Promise<DeliveryOutcome> {
    const { message } = row;
    if (message.kind !== 'status_delivery') return { kind: 'failed', reason: 'not_a_status_mail' };
    const delivery = message.payload;
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => this.#prepare(query, row, delivery));
    if (prepared.status === 'cancel') return { kind: 'cancelled', reason: prepared.reason };
    try {
      await this.#o.mailer.send(
        { to: prepared.to, subject: prepared.texts.subject, text: prepared.texts.text, messageId: messageIdOf(row.id, this.#o.messageIdDomain), kind: 'notification' },
        { signal },
      );
      return { kind: 'sent' };
    } catch (error) {
      return mailOutcome(error);
    }
  }

  async #prepare(query: Query, row: TakenStatusRow, delivery: StatusDelivery): Promise<Prepared> {
    const { orgId } = row;
    const [subscriber] = await query('SELECT value, type, confirmed_at, unsubscribed_at FROM subscribers WHERE org_id = $1 AND id = $2 AND page_id = $3', [
      orgId,
      delivery.subscriberId,
      delivery.pageId,
    ]);
    const to = text(subscriber?.['value']);
    const active = subscriber !== undefined && subscriber['type'] === 'email' && time(subscriber['confirmed_at']) !== null && subscriber['unsubscribed_at'] === null;
    if (!active || to === null) return { status: 'cancel', reason: 'recipient_gone' };
    const [page] = await query('SELECT name, slug, options FROM status_pages WHERE org_id = $1 AND id = $2', [orgId, delivery.pageId]);
    const name = text(page?.['name']);
    const slug = text(page?.['slug']);
    const options: unknown = page?.['options'];
    const off = typeof options === 'object' && options !== null && Reflect.get(options, 'subscriptions') === false;
    if (name === null || slug === null || off) return { status: 'cancel', reason: 'recipient_gone' };
    const { keys, publicUrl } = this.#o.links;
    const facts: PageFacts = {
      name,
      url: pageUrl(publicUrl, slug),
      // The subscriber's lasting link (T-270): the same for every mail under the first key; it does not expire.
      unsubscribeUrl: unsubscribeUrl(publicUrl, slug, await keptUnsubscribeToken(query, keys, orgId, delivery)),
      timeZone: await orgTimeZone(query, orgId),
    };
    const texts = await this.#texts(query, row, delivery, facts);
    return texts === null ? { status: 'cancel', reason: 'subject_gone' } : { status: 'send', to, texts };
  }

  async #texts(query: Query, row: TakenStatusRow, delivery: StatusDelivery, page: PageFacts): Promise<StatusTexts | null> {
    const { subject } = delivery;
    if (subject.type === 'update') {
      const [update] = await query('SELECT state, message, at FROM status_updates WHERE org_id = $1 AND id = $2 AND page_id = $3', [row.orgId, subject.updateId, delivery.pageId]);
      const state: unknown = update?.['state'];
      const message = text(update?.['message']);
      const at = time(update?.['at']);
      if (!isUpdateState(state) || message === null || at === null) return null;
      return updateTexts(page, { state, message, atMs: at });
    }
    const [planned] = await query('SELECT title, message, starts_at, ends_at FROM maintenance_windows WHERE org_id = $1 AND id = $2', [row.orgId, subject.maintenanceId]);
    const title = text(planned?.['title']);
    const message = text(planned?.['message']);
    const starts = time(planned?.['starts_at']);
    const ends = time(planned?.['ends_at']);
    // Moved (another start: announced again under its own group) or over: nothing to announce any more.
    if (title === null || message === null || starts === null || ends === null || starts !== subject.startsAt || ends <= row.nowMs) return null;
    return maintenanceTexts(page, { title, message, startsAtMs: starts, endsAtMs: ends });
  }
}
