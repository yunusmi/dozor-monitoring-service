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
import { type IncidentMailAudience, incidentMailWords, zoneOr } from '@dozor/core/notify';
import { type BrandLang, brandedHtml, brandOrigin, type MailContent, mailText, renderMail, textToHtml } from '@dozor/mailer/layout';
import { type Mailer, MailerError } from '@dozor/mailer/mailer';
import { uuidv7 } from '@dozor/database/client';
import { personErrorText } from '../../checks/result.ts';
import { logRefusal, timelineWithEvent } from '../../incidents/realtime.ts';
import type { Logger } from '../../logger.ts';
import type { DeliveryOutcome, MessageHandler, TakenRow } from '../core/consumer.ts';
import { emailAddresses } from '../core/audience.ts';
import { loadChannel, loadContact, loadIncident, loadRecipient, loadRoundPlace, loadTemplate } from '../core/load.ts';
import { EMAIL_BODY_LIMIT, SCOPE_TIMEOUT_MS } from '../core/params.ts';
import type { Delivery, Notice, Target } from '../core/payload.ts';
import { emailTexts, type EmailTexts, type MessageFacts, textLocaleOf } from '../core/render.ts';
import type { Query, TenantRunner } from '../core/rows.ts';
import { noticeTexts } from '../oncall/texts.ts';
import { noticeMail, type NoticeMailInput } from './notice-mail.ts';

export interface EmailOptions {
  readonly app: TenantRunner;
  readonly mailer: Pick<Mailer, 'send'>;
  readonly logger: Logger;
  /** Domain of the Message-IDs (the sending domain of the deployment), e.g. `notify.dozor.example`. */
  readonly messageIdDomain: string;
  /**
   * T-485: PUBLIC_URL of the web app, the origin of the brand images of the HTML part; absent or null: no layout (a tenant template goes
   * as its own HTML part, a built-in text as plain text only, as before).
   */
  readonly brandOrigin?: string | null;
}

/**
 * The HTML part of T-485 (the older layout: the text as paragraphs under the header image). No alert uses it since T-557 (alertMail);
 * kept only because the API's channel test mail (apps/api alerting/channel-test.ts) is asserted to be this HTML, until that mail moves
 * to the layout of mails/ too.
 */
export function alertHtml(texts: EmailTexts, origin: string | null | undefined, lang: BrandLang): string | undefined {
  const bodyHtml = texts.html ?? textToHtml(texts.text);
  return brandedHtml({ origin, lang, title: texts.subject, bodyHtml, maxBytes: EMAIL_BODY_LIMIT }) ?? texts.html;
}

/** What an alert mail says besides the facts of its texts (T-557). */
export interface AlertMailFacts {
  readonly audience: IncidentMailAudience;
  /** The incident the button opens; null: a page about no incident (round_invalid), no button. */
  readonly incidentId: string | null;
  readonly nowMs: number;
  readonly resolvedAtMs: number | null;
  readonly likelyCause: string | null;
  readonly handledBy: string | null;
  readonly alsoAffected: number;
  /** The company's or the recipient's zone (see prepare). */
  readonly timeZone: string;
  /** A person (their settings link in the footer), not an address of a company channel. */
  readonly person: boolean;
}

export interface AlertMail {
  readonly subject: string;
  readonly text: string;
  readonly html?: string;
}

/** The link to the incident page on PUBLIC_URL; null without a usable origin or an incident. */
export function incidentUrl(origin: string | null | undefined, incidentId: string | null): string | null {
  const base = brandOrigin(origin);
  return base === null || incidentId === null ? null : `${base}/incidents/${encodeURIComponent(incidentId)}`;
}

/**
 * The mail of an alert (T-557, mails/ down, warn, esc, up): the words of core incidentMailWords in the layout of @dozor/mailer/layout,
 * with the button to the incident page in the HTML and its URL in the text part. A tenant template (sanitised by core renderTemplate,
 * never loosened here) takes the place of the label, heading, reason and facts, with the same button and footer under it. Without
 * PUBLIC_URL there is no link and no layout: a tenant template goes as its own HTML part (as before T-485), a built-in text as plain text;
 * a layout larger than the body limit of the mailer does the same (an alert is never lost to the layout).
 */
export function alertMail(texts: EmailTexts, facts: MessageFacts, mail: AlertMailFacts, origin: string | null | undefined): AlertMail {
  const lang: BrandLang = textLocaleOf(facts.locale);
  const url = incidentUrl(origin, mail.incidentId);
  const base = brandOrigin(origin);
  const words = incidentMailWords({
    event: facts.event,
    locale: facts.locale,
    audience: mail.audience,
    title: facts.title,
    serviceName: facts.serviceName,
    envName: facts.envName,
    incidentNumber: facts.incidentNumber,
    startedAtMs: facts.startedAtMs,
    resolvedAtMs: mail.resolvedAtMs,
    nowMs: mail.nowMs,
    timeZone: mail.timeZone,
    reason: personErrorText(facts.checkError ?? null, facts.checkKind ?? null, facts.locale),
    likelyCause: mail.likelyCause,
    handledBy: mail.handledBy,
    alsoAffected: mail.alsoAffected,
    hasLink: url !== null,
  });
  const content: MailContent = {
    lang,
    subject: words.subject,
    preheader: words.preheader,
    badge: words.badge,
    heading: words.heading,
    lead: words.lead,
    facts: words.facts,
    button: words.button === null ? null : { label: words.button, href: url },
    note: words.note,
    footer: [words.footer],
    footerLinks: mail.person && base !== null ? [{ label: words.settings, href: `${base}/profile` }] : [],
  };
  const text = mailText(content);
  const tenant = texts.html;
  const layout = tenant === undefined ? content : { ...content, badge: null, heading: null, lead: [], facts: [], bodyHtml: tenant };
  const html = renderMail(layout, { origin, maxBytes: EMAIL_BODY_LIMIT }) ?? tenant;
  return { subject: words.subject, text, ...(html === undefined ? {} : { html }) };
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

type Prepared =
  | { readonly status: 'send'; readonly to: string; readonly texts: EmailTexts; readonly facts: MessageFacts; readonly mail: AlertMailFacts }
  | { readonly status: 'cancel'; readonly reason: string };

/** What a notice mail needs: the address and the texts. */
type PreparedNotice = ({ readonly status: 'send'; readonly to: string } & NoticeMailInput) | { readonly status: 'cancel'; readonly reason: string };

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
    const prepared = await this.#o.app.tenant(row.orgId, { timeoutMs: SCOPE_TIMEOUT_MS }, ({ query }) => prepare(query, row.orgId, delivery, row.nowMs));
    if (prepared.status === 'cancel') return { kind: 'cancelled', reason: prepared.reason };
    const where = { orgId: row.orgId, outboxId: row.id };
    if (prepared.texts.problems.length > 0) this.#o.logger.warn('notifier.render_problems', { ...where, problems: prepared.texts.problems });
    const mail = alertMail(prepared.texts, prepared.facts, prepared.mail, this.#o.brandOrigin);
    try {
      await this.#o.mailer.send(
        {
          to: prepared.to,
          subject: mail.subject,
          text: mail.text,
          ...(mail.html === undefined ? {} : { html: mail.html }),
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
    // T-557: the layout of mails/ with the button to the page of the notice; the text keeps its words and gets the link under them
    const mail = noticeMail(prepared, this.#o.brandOrigin);
    try {
      await this.#o.mailer.send(
        {
          to: prepared.to,
          subject: prepared.subject,
          text: mail.text,
          ...(mail.html === undefined ? {} : { html: mail.html }),
          messageId: messageIdOf(row.id, this.#o.messageIdDomain),
          kind: 'notification',
        },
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
  return {
    status: 'send',
    to,
    subject: texts.subject,
    body: texts.body,
    text: texts.text,
    event: texts.event,
    severity: texts.severity,
    locale: texts.locale,
    person: notice.target.type === 'contact',
  };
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

/** Why the recipient gets an alert mail (the footer of T-557): an address of a company channel, or the audience of the message. */
export function mailAudienceOf(delivery: Delivery): IncidentMailAudience {
  if (delivery.target.type === 'channel') return 'channel';
  const { subject } = delivery;
  if (subject.type === 'round_invalid' || subject.audience === 'admins') return 'admins';
  if (subject.audience === 'escalation') return 'escalation';
  if (subject.audience === 'recovery') return 'recovery';
  return 'on_call';
}

async function prepare(query: Query, orgId: string, delivery: Delivery, nowMs: number): Promise<Prepared> {
  const to = await address(query, orgId, delivery.target);
  if (to === null) return { status: 'cancel', reason: 'recipient_gone' };
  const timeZone = await orgTimeZone(query, orgId);
  const { subject } = delivery;
  let about: Omit<MessageFacts, 'timeZone' | 'locale'>;
  let extra: Pick<AlertMailFacts, 'incidentId' | 'resolvedAtMs' | 'likelyCause' | 'handledBy' | 'alsoAffected'>;
  if (subject.type === 'incident') {
    const incident = await loadIncident(query, orgId, subject.incidentId);
    if (incident === null) return { status: 'cancel', reason: 'incident_gone' };
    if (delivery.cancelOnAck && incident.status !== 'triggered') return { status: 'cancel', reason: `incident_${incident.status}` };
    extra = {
      incidentId: incident.id === '' ? subject.incidentId : incident.id,
      resolvedAtMs: incident.resolvedAtMs,
      likelyCause: incident.causeName,
      handledBy: incident.ackedByName,
      alsoAffected: incident.groupedCount,
    };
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
    extra = { incidentId: null, resolvedAtMs: null, likelyCause: null, handledBy: null, alsoAffected: 0 };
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
  // T-557: the times of the mail in the zone of the person; an address of a company channel (and a person without a known zone) reads
  // them in the zone of the company. A tenant template keeps the zone of the company, as before.
  const recipient = delivery.target.type === 'contact' ? await loadRecipient(query, orgId, delivery.target.userId) : null;
  const locale = recipient === null ? undefined : recipient.locale;
  const facts: MessageFacts = { ...about, timeZone, locale };
  // the pages with a built-in text only never read a tenant template
  const template = delivery.event === 'round_invalid' || delivery.event === 'escalation_invalid' ? null : await loadTemplate(query, orgId, delivery.event, 'email');
  const mail: AlertMailFacts = {
    ...extra,
    audience: mailAudienceOf(delivery),
    nowMs,
    timeZone: zoneOr(recipient?.timeZone, timeZone),
    person: recipient !== null,
  };
  return { status: 'send', to, texts: emailTexts(facts, template), facts, mail };
}
