// Email deliveries: one row, one address, one mail (a refusal of one recipient never stops the mail of others: they are other rows).
// The texts are read in the scope of the company, the mail is sent after that transaction (no transaction waits for SMTP).
// Outcomes of the mailer (packages/mailer):
//   temporary -> retry (bounded by the attempts and the expiry)
//   permanent -> failed
//   unknown   -> the body went out and the answer is missing: the mail may have arrived. Never retried automatically (Q-61: show it,
//                a person may resend); shown on the incident as a note `delivery_unknown` and logged.
// The scope of a mailer error is only a hint and decides nothing here (whoever chooses an address must not silence the others).
// Notices (T-340: swap notices, digests, shift reminders, SLO burn alerts; source notice) are mailed the same way, with the plain built-in
// text of notifier/oncall texts.ts in the recipient's language; an `unknown` result leaves no note (there is no incident).
import { type Mailer, MailerError } from '@dozor/mailer/mailer';
import { uuidv7 } from '@dozor/database/client';
import { logRefusal, timelineWithEvent } from '../../incidents/realtime.ts';
import type { Logger } from '../../logger.ts';
import type { DeliveryOutcome, MessageHandler, TakenRow } from '../core/consumer.ts';
import { emailAddresses } from '../core/audience.ts';
import { loadChannel, loadContact, loadIncident, loadRoundPlace, loadTemplate, loadUserLocale } from '../core/load.ts';
import { SCOPE_TIMEOUT_MS } from '../core/params.ts';
import type { Delivery, Notice, Target } from '../core/payload.ts';
import { emailTexts, type EmailTexts, type MessageFacts } from '../core/render.ts';
import type { Query, TenantRunner } from '../core/rows.ts';
import { noticeTexts } from '../oncall/texts.ts';

export interface EmailOptions {
  readonly app: TenantRunner;
  readonly mailer: Pick<Mailer, 'send'>;
  readonly logger: Logger;
  /** Domain of the Message-IDs (the sending domain of the deployment), e.g. `notify.dozor.example`. */
  readonly messageIdDomain: string;
}

const DOMAIN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,120}[A-Za-z0-9])?$/;

/** The Message-ID of a row: the same for every attempt, so a resend after `unknown` is recognisable. */
export function messageIdOf(outboxId: string, domain: string): string {
  return `<dozor-${outboxId}@${domain}>`;
}

/** What the mailer's error means for the outbox. Anything that is not a MailerError is a bug of this process: retried. */
export function mailOutcome(error: unknown): Exclude<DeliveryOutcome, { kind: 'sent' | 'cancelled' }> {
  if (!(error instanceof MailerError)) return { kind: 'retry', reason: 'mail_error' };
  const reason = `mail.${error.code}`;
  if (error.outcome === 'unknown') return { kind: 'unknown', reason };
  if (error.outcome === 'permanent') return { kind: 'failed', reason };
  return { kind: 'retry', reason };
}

type Prepared = { readonly status: 'send'; readonly to: string; readonly texts: EmailTexts } | { readonly status: 'cancel'; readonly reason: string };

/** What a notice mail needs: the address and the plain text. */
type PreparedNotice = { readonly status: 'send'; readonly to: string; readonly subject: string; readonly text: string } | { readonly status: 'cancel'; readonly reason: string };

export class EmailSender implements MessageHandler {
  readonly #o: EmailOptions;

  constructor(options: EmailOptions) {
    if (!DOMAIN.test(options.messageIdDomain)) throw new RangeError('messageIdDomain must be a host name');
    this.#o = options;
  }

  async handle(row: TakenRow, signal: AbortSignal): Promise<DeliveryOutcome> {
    const { message } = row;
    if (message.kind === 'notice' && message.payload.channel === 'email') return this.#notice(row, message.payload, signal);
    if (message.kind !== 'delivery' || message.payload.channel !== 'email') return { kind: 'failed', reason: 'not_an_email' };
    const delivery = message.payload;
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => prepare(query, row.orgId, delivery));
    if (prepared.status === 'cancel') return { kind: 'cancelled', reason: prepared.reason };
    const where = { orgId: row.orgId, outboxId: row.id };
    if (prepared.texts.problems.length > 0) this.#o.logger.warn('notifier.render_problems', { ...where, problems: prepared.texts.problems });
    try {
      await this.#o.mailer.send(
        {
          to: prepared.to,
          subject: prepared.texts.subject,
          text: prepared.texts.text,
          ...(prepared.texts.html === undefined ? {} : { html: prepared.texts.html }),
          messageId: messageIdOf(row.id, this.#o.messageIdDomain),
          kind: 'notification',
        },
        { signal },
      );
      return { kind: 'sent' };
    } catch (error) {
      const outcome = mailOutcome(error);
      if (outcome.kind === 'unknown' && delivery.subject.type === 'incident') {
        const incidentId = delivery.subject.incidentId;
        await this.#o.app
          .tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => noteUnknown(query, row.orgId, incidentId, row.id, this.#o.logger))
          .catch((noteError: unknown) => this.#o.logger.error('notifier.note_failed', noteError, where));
      }
      return outcome;
    }
  }

  async #notice(row: TakenRow, notice: Notice, signal: AbortSignal): Promise<DeliveryOutcome> {
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => prepareNotice(query, row.orgId, notice));
    if (prepared.status === 'cancel') return { kind: 'cancelled', reason: prepared.reason };
    try {
      await this.#o.mailer.send(
        { to: prepared.to, subject: prepared.subject, text: prepared.text, messageId: messageIdOf(row.id, this.#o.messageIdDomain), kind: 'notification' },
        { signal },
      );
      return { kind: 'sent' };
    } catch (error) {
      return mailOutcome(error);
    }
  }
}

async function prepareNotice(query: Query, orgId: string, notice: Notice): Promise<PreparedNotice> {
  const to = await address(query, orgId, notice.target);
  if (to === null) return { status: 'cancel', reason: 'recipient_gone' };
  const texts = await noticeTexts(query, orgId, notice);
  if (texts.status === 'cancel') return texts;
  return { status: 'send', to, subject: texts.subject, text: texts.text };
}

/** A system note on the incident: this mail may or may not have arrived. Keys only. */
async function noteUnknown(query: Query, orgId: string, incidentId: string, outboxId: string, logger: Logger): Promise<void> {
  await query('SELECT id FROM orgs WHERE id = $1 FOR KEY SHARE', [orgId]);
  const eventId = uuidv7();
  const insert = {
    sql: `INSERT INTO incident_events (org_id, id, incident_id, type, actor_id, data) VALUES ($1, $2, $3, 'note', NULL, $4::jsonb)`,
    values: [orgId, eventId, incidentId, JSON.stringify({ kind: 'delivery_unknown', channel: 'email', outboxId })],
  };
  // The note and its incident.event for the panel in one statement (T-378).
  const statement = timelineWithEvent(orgId, { insert, incidentId, eventId, eventType: 'note' }, logRefusal(logger, 'incident.event'));
  await query(statement.sql, statement.values);
}

async function orgTimeZone(query: Query, orgId: string): Promise<string> {
  const rows = await query('SELECT timezone FROM orgs WHERE id = $1', [orgId]);
  const zone = rows[0]?.['timezone'];
  return typeof zone === 'string' ? zone : 'UTC';
}

async function address(query: Query, orgId: string, target: Target): Promise<string | null> {
  if (target.type === 'contact') {
    const contact = await loadContact(query, target.userId, target.contactId);
    return contact !== null && contact.type === 'email' && contact.verifiedAtMs !== null ? contact.value : null;
  }
  const channel = await loadChannel(query, orgId, target.channelId);
  if (channel === null || !channel.enabled || channel.type !== 'email' || target.address === undefined) return null;
  // the address must still belong to the channel: one removed meanwhile gets nothing
  return emailAddresses(channel.config).addresses.includes(target.address) ? target.address : null;
}

async function prepare(query: Query, orgId: string, delivery: Delivery): Promise<Prepared> {
  const to = await address(query, orgId, delivery.target);
  if (to === null) return { status: 'cancel', reason: 'recipient_gone' };
  const timeZone = await orgTimeZone(query, orgId);
  const { subject } = delivery;
  let about: Omit<MessageFacts, 'timeZone' | 'locale'>;
  if (subject.type === 'incident') {
    const incident = await loadIncident(query, orgId, subject.incidentId);
    if (incident === null) return { status: 'cancel', reason: 'incident_gone' };
    if (delivery.cancelOnAck && incident.status !== 'triggered') return { status: 'cancel', reason: `incident_${incident.status}` };
    about = {
      event: delivery.event,
      incidentNumber: Number.isSafeInteger(incident.number) ? incident.number : null,
      title: incident.title,
      severity: incident.severity,
      envName: incident.envName,
      serviceName: incident.serviceName,
      startedAtMs: incident.startedAtMs,
      // T-431: {{check.error}}, read with the incident
      checkError: incident.checkError,
      checkKind: incident.checkKind,
    };
  } else {
    const place = await loadRoundPlace(query, orgId, subject.checkId, subject.envId);
    about = {
      event: 'round_invalid',
      incidentNumber: null,
      title: place.serviceName ?? '',
      severity: 'critical',
      envName: place.envName,
      serviceName: place.serviceName,
      startedAtMs: subject.roundAt,
    };
  }
  // Only a person has a language; a company channel (an address list) has none and stays Russian. Read once the delivery is known to go
  // out (after the acknowledgement check), for both branches alike (T-326).
  const locale = delivery.target.type === 'contact' ? await loadUserLocale(query, orgId, delivery.target.userId) : undefined;
  const facts: MessageFacts = { ...about, timeZone, locale };
  // the pages with a built-in text only never read a tenant template
  const template = delivery.event === 'round_invalid' || delivery.event === 'escalation_invalid' ? null : await loadTemplate(query, orgId, delivery.event, 'email');
  return { status: 'send', to, texts: emailTexts(facts, template) };
}
