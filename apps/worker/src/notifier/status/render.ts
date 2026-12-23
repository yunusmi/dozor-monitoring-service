// Texts of the status page mails (T-271): Russian first, English below (the page has no language of its own yet, like the confirmation
// mail of the API, public/mail.ts). Plain text only. Customer text (page name, update, window) goes through core: the subject as one safe
// line (safeSubject), the body without control, bidi or lone surrogate characters (stripUnsafe keeps LF and tab). Every mail carries the
// unsubscribe link; times are shown in the time zone of the company and in UTC.
import { capCodePoints, isValidTimeZone, localParts, MAX_SUBJECT_LENGTH, offsetMs, safeSubject, stripUnsafe } from '@dozor/core/notify';

export type UpdateState = 'investigating' | 'identified' | 'monitoring' | 'resolved' | 'maintenance';

const STATES: Readonly<Record<UpdateState, { readonly ru: string; readonly en: string }>> = {
  investigating: { ru: 'Выясняем причину', en: 'Investigating' },
  identified: { ru: 'Причина найдена', en: 'Identified' },
  monitoring: { ru: 'Наблюдаем', en: 'Monitoring' },
  resolved: { ru: 'Решено', en: 'Resolved' },
  maintenance: { ru: 'Плановые работы', en: 'Maintenance' },
};

export function isUpdateState(value: unknown): value is UpdateState {
  return typeof value === 'string' && Object.hasOwn(STATES, value);
}

export interface PageFacts {
  readonly name: string;
  /** `<STATUS_PUBLIC_URL>/<slug>` */
  readonly url: string;
  readonly unsubscribeUrl: string;
  readonly timeZone: string;
}

export interface UpdateFacts {
  readonly state: UpdateState;
  readonly message: string;
  readonly atMs: number;
}

export interface MaintenanceFacts {
  readonly title: string;
  readonly message: string;
  readonly startsAtMs: number;
  readonly endsAtMs: number;
}

export interface StatusTexts {
  readonly subject: string;
  readonly text: string;
}

/** Bound of customer text in a body (the columns are at most 4000 characters; a page name 120). */
const MAX_BODY_TEXT = 4_000;
const MAX_NAME = 120;

const body = (value: string, max = MAX_BODY_TEXT): string => capCodePoints(stripUnsafe(value.replace(/\r\n?/g, '\n'), true), max).trim();
const line = (value: string, max: number): string => safeSubject(value, max);

const pad = (n: number): string => String(n).padStart(2, '0');

/** `2026-12-06 03:00 (Europe/Berlin, UTC+01:00)`; a zone that is not valid is shown as UTC. */
export function formatInstant(ms: number, timeZone: string): string {
  const zone = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  const p = localParts(ms, zone);
  const offset = Math.round(offsetMs(ms, zone) / 60_000);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  const date = `${String(p.year)}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
  return `${date} (${zone}, UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)})`;
}

/** The subject: fixed words and customer text as one safe line, never empty. */
function subjectOf(head: string, page: string, tail: string): string {
  const name = line(page, MAX_NAME);
  const rest = line(tail, MAX_SUBJECT_LENGTH);
  return safeSubject(`${head} «${name === '' ? 'Статус' : name}»${rest === '' ? '' : `: ${rest}`}`, MAX_SUBJECT_LENGTH);
}

/** Where the text goes (T-381): a mail, or a Telegram message (plain text, no markup, at most TELEGRAM_MAX_TEXT). */
export type TextChannel = 'email' | 'telegram';

function footer(page: PageFacts, channel: TextChannel): string[] {
  return [
    '',
    `Страница статуса: ${page.url}`,
    `${channel === 'email' ? 'Отписаться от писем' : 'Отписаться'}: ${page.unsubscribeUrl}`,
    '',
    '---',
  ];
}

function englishFooter(page: PageFacts): string[] {
  return ['', `Status page: ${page.url}`, `Unsubscribe: ${page.unsubscribeUrl}`];
}

/** The longest text of a Telegram message (Bot API sendMessage: 4096 characters, counted in UTF-16 units). */
export const TELEGRAM_MAX_TEXT = 4096;

/** At most `max` UTF-16 units of `text`, never half a surrogate pair; a cut text ends with `…`. */
export function cutUnits(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 1) return '';
  let end = max - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** A Telegram text: the customer's message is shortened so that the whole text, both languages and the links, fits one message. */
function fitTelegram(build: (message: string) => string, message: string): string {
  // the message adds two line ends where it was left out as empty (maintenance) and the cut adds `…`
  const room = TELEGRAM_MAX_TEXT - build('').length - 3;
  const text = build(cutUnits(message, Math.max(0, room)));
  if (text.length > TELEGRAM_MAX_TEXT) throw new RangeError('a status text without its message is longer than a Telegram message');
  return text;
}

/** A mail (subject and text) or, with `telegram`, a Telegram message (the subject is not sent; the text fits one message). */
export function updateTexts(page: PageFacts, update: UpdateFacts, channel: TextChannel = 'email'): StatusTexts {
  const subject = subjectOf('Обновление статуса', page.name, STATES[update.state].ru);
  const build = (message: string): string => updateBody(page, { ...update, message }, channel);
  return { subject, text: channel === 'telegram' ? fitTelegram(build, update.message) : build(update.message) };
}

function updateBody(page: PageFacts, update: UpdateFacts, channel: TextChannel): string {
  const state = STATES[update.state];
  const name = line(page.name, MAX_NAME);
  const message = body(update.message);
  const at = formatInstant(update.atMs, page.timeZone);
  return [
    `Новое обновление на странице статуса «${name}».`,
    `Состояние: ${state.ru}`,
    `Время: ${at}`,
    '',
    message,
    ...footer(page, channel),
    `A new update on the status page "${name}".`,
    `State: ${state.en}`,
    `Time: ${at}`,
    ...englishFooter(page),
  ].join('\n');
}

export function maintenanceTexts(page: PageFacts, planned: MaintenanceFacts, channel: TextChannel = 'email'): StatusTexts {
  const subject = subjectOf('Плановые работы', page.name, planned.title);
  const build = (message: string): string => maintenanceBody(page, { ...planned, message }, channel);
  return { subject, text: channel === 'telegram' ? fitTelegram(build, planned.message) : build(planned.message) };
}

function maintenanceBody(page: PageFacts, planned: MaintenanceFacts, channel: TextChannel): string {
  const name = line(page.name, MAX_NAME);
  const title = line(planned.title, MAX_SUBJECT_LENGTH);
  const message = body(planned.message);
  const starts = formatInstant(planned.startsAtMs, page.timeZone);
  const ends = formatInstant(planned.endsAtMs, page.timeZone);
  return [
    `Запланированы работы, которые затронут страницу статуса «${name}».`,
    `Работы: ${title}`,
    `Начало: ${starts}`,
    `Окончание: ${ends}`,
    ...(message === '' ? [] : ['', message]),
    ...footer(page, channel),
    `Scheduled maintenance affects the status page "${name}".`,
    `Maintenance: ${title}`,
    `Starts: ${starts}`,
    `Ends: ${ends}`,
    ...englishFooter(page),
  ].join('\n');
}

/**
 * T-381: the JSON body of a webhook POST to a status subscriber. Customer text goes as JSON strings (the receiver escapes it); the
 * update or window is the one of the page as published. `unsubscribe` names the token and the page link that stops the subscription
 * (POST `{token}` to `/public/v1/<slug>/subscriptions/unsubscribe` of the API, or open the link).
 */
export interface WebhookPage {
  readonly name: string;
  readonly url: string;
}

export type WebhookEvent =
  | { readonly event: 'status.update'; readonly update: UpdateFacts }
  | { readonly event: 'status.maintenance'; readonly maintenance: MaintenanceFacts }
  /** The confirmation: the token to POST to `/subscriptions/confirm` (or open `url`) and the signing secret of every later POST. */
  | { readonly event: 'subscription.confirm'; readonly confirm: { readonly token: string; readonly url: string }; readonly signingSecret: string }
  /** A confirmed URL asked again: its signing secret again, and the unsubscribe link. */
  | { readonly event: 'subscription.active'; readonly signingSecret: string };

export function webhookBody(
  deliveryId: string,
  sentAtMs: number,
  page: WebhookPage,
  unsubscribe: { readonly token: string; readonly url: string },
  what: WebhookEvent,
): string {
  const base = { v: 1, delivery_id: deliveryId, event: what.event, sent_at: new Date(sentAtMs).toISOString(), page: { name: line(page.name, MAX_NAME), url: page.url } };
  const tail = { unsubscribe: { token: unsubscribe.token, url: unsubscribe.url } };
  switch (what.event) {
    case 'status.update':
      return JSON.stringify({
        ...base,
        update: { state: what.update.state, message: body(what.update.message), at: new Date(what.update.atMs).toISOString() },
        ...tail,
      });
    case 'status.maintenance':
      return JSON.stringify({
        ...base,
        maintenance: {
          title: line(what.maintenance.title, MAX_SUBJECT_LENGTH),
          message: body(what.maintenance.message),
          starts_at: new Date(what.maintenance.startsAtMs).toISOString(),
          ends_at: new Date(what.maintenance.endsAtMs).toISOString(),
        },
        ...tail,
      });
    case 'subscription.confirm':
      return JSON.stringify({ ...base, confirm: { token: what.confirm.token, url: what.confirm.url }, signing_secret: what.signingSecret, ...tail });
    case 'subscription.active':
      return JSON.stringify({ ...base, signing_secret: what.signingSecret, ...tail });
  }
}
