// The Telegram message of a delivery: HTML text (parse_mode HTML) and the inline keyboard of N5 «Беру» / «Открыть».
// The text is the tenant's template for (event, telegram) rendered by core (escaped values, Telegram's tag list, cut to 4096 visible
// characters), else the built-in text of core/render.ts with every line escaped. A template that cannot be rendered falls back to the
// built-in text and is reported. Values come from the database of the company; nothing here is logged.
import { escapeHtml, N5_VARIABLES, renderTemplate, TELEGRAM_MAX_LENGTH, truncateRenderedHtml } from '@dozor/core/notify';
import { MAX_VALUE_LENGTH } from '../core/params.ts';
import type { MessageEvent } from '../core/payload.ts';
import { builtInText, type MessageFacts, normaliseTemplate, type TextLocale, textLocaleOf, templateContext } from '../core/render.ts';

/** Button texts of N5 in Russian: a chat of the company has no language, and Russian is the default of a person (DECISIONS T-264). */
export const ACK_LABEL = 'Беру';
export const OPEN_LABEL = 'Открыть';

/**
 * Button texts per language of the private chat of a person (users.locale, exact 'en' only; T-326). The English words are those of the
 * web app's N5 preview (btnTake / btnOpen) and of the iOS action "Take it".
 */
export const BUTTON_LABELS: Readonly<Record<TextLocale, { readonly ack: string; readonly open: string }>> = Object.freeze({
  ru: Object.freeze({ ack: ACK_LABEL, open: OPEN_LABEL }),
  en: Object.freeze({ ack: 'Take it', open: 'Open' }),
});

export interface TelegramText {
  readonly text: string;
  /** Codes of the render problems, to be logged. */
  readonly problems: readonly string[];
}

/** The built-in text: the subject in bold, the facts below, every line escaped for parse_mode HTML. */
export function builtInHtml(facts: MessageFacts): string {
  const [head = '', ...rest] = builtInText(facts).split('\n');
  const html = [`<b>${escapeHtml(head)}</b>`, ...rest.map(escapeHtml)].join('\n');
  return truncateRenderedHtml(html, TELEGRAM_MAX_LENGTH).text;
}

/** The HTML of a notice (T-340) from its plain built-in texts: the subject in bold, the body below, every line escaped, cut to the limit. */
export function noticeHtml(subject: string, body: string): string {
  const html = [`<b>${escapeHtml(subject)}</b>`, ...(body === '' ? [] : body.split('\n').map(escapeHtml))].join('\n');
  return truncateRenderedHtml(html, TELEGRAM_MAX_LENGTH).text;
}

export function telegramText(facts: MessageFacts, template: string | null): TelegramText {
  if (template === null) return { text: builtInHtml(facts), problems: [] };
  const result = renderTemplate(normaliseTemplate(template), templateContext(facts), {
    channel: 'telegram',
    variables: N5_VARIABLES,
    timeZone: facts.timeZone,
    limit: TELEGRAM_MAX_LENGTH,
    maxValueLength: MAX_VALUE_LENGTH,
  });
  if (!result.ok) return { text: builtInHtml(facts), problems: ['notifier.template_unrenderable', ...result.errors.map((e) => e.code)] };
  return { text: result.text, problems: result.problems.map((p) => p.code) };
}

export type InlineButton = { readonly text: string; readonly callback_data: string } | { readonly text: string; readonly url: string };

/** Events whose message asks somebody to take the incident: «Беру» makes sense only there. */
const ACKABLE: ReadonlySet<MessageEvent> = new Set<MessageEvent>(['warning', 'critical', 'escalation']);

export interface KeyboardInput {
  readonly event: MessageEvent;
  /** Status of the incident when the message is made; null for a message that is not about an incident. */
  readonly incidentStatus: string | null;
  readonly incidentId: string | null;
  /** The signed callback data of «Беру», or null when the message carries none. */
  readonly ackData: string | null;
  /** Origin of the web app, or null: no «Открыть». */
  readonly openUrlBase: string | null;
  /** users.locale of the person of a private chat; absent for a chat of the company. Anything but the exact 'en' gives Russian. */
  readonly locale?: string | null | undefined;
}

/** One row: «Беру» while the incident waits for somebody, «Открыть» whenever the web app is known. Null: no keyboard. */
export function keyboardOf(input: KeyboardInput): InlineButton[][] | null {
  const labels = BUTTON_LABELS[textLocaleOf(input.locale)];
  const row: InlineButton[] = [];
  if (input.ackData !== null && wantsAck(input.event, input.incidentStatus)) row.push({ text: labels.ack, callback_data: input.ackData });
  if (input.openUrlBase !== null && input.incidentId !== null) row.push({ text: labels.open, url: `${input.openUrlBase}/incidents/${input.incidentId}` });
  return row.length === 0 ? null : [row];
}

/** Whether «Беру» would be shown (the sender signs the callback only then). */
export function wantsAck(event: MessageEvent, incidentStatus: string | null): boolean {
  return incidentStatus === 'triggered' && ACKABLE.has(event);
}

export interface ChatAddress {
  /** A numeric chat id (`-100…`, a private chat: the user id) or `@channelusername`. */
  readonly chatId: string;
  /** A topic of a forum group (message_thread_id), or null. */
  readonly topicId: number | null;
}

/** A chat id Telegram accepts: an integer, or the @username of a public channel or group. */
export const CHAT_ID = /^(?:-?[1-9][0-9]{0,19}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

/** The body of sendMessage. */
export function sendMessageBody(address: ChatAddress, text: string, keyboard: InlineButton[][] | null): Record<string, unknown> {
  return {
    chat_id: address.chatId,
    ...(address.topicId === null ? {} : { message_thread_id: address.topicId }),
    text,
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    ...(keyboard === null ? {} : { reply_markup: { inline_keyboard: keyboard } }),
  };
}
