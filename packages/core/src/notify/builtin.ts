// Built-in notification texts (T-334): ONE source of the words for both apps. The worker sends the built-in text when a company has
// no template for (event, channel) or one that cannot be rendered (apps/worker/src/notifier/core/render.ts); the API shows the default
// template of the same words in the editor of N5 when the company never saved one. Russian is the default language: only an exact 'en'
// (users.locale) gives English (DECISIONS T-264). Pure: no I/O, no clock.
import { MAX_SUBJECT_LENGTH, safeSubject } from './email.ts';
import { escapeHtml, type TemplateChannel } from './template.ts';

/** Events with a built-in text: the template events of a company and two pages of the admins that only ever get the built-in text. */
export const BUILT_IN_EVENTS = ['warning', 'critical', 'escalation', 'recovery', 'round_invalid', 'escalation_invalid'] as const;
export type BuiltInEvent = (typeof BUILT_IN_EVENTS)[number];

export const TEXT_LOCALES = ['ru', 'en'] as const;
/** Language of the built-in texts. */
export type TextLocale = (typeof TEXT_LOCALES)[number];

/** The locale of a recipient from a stored value; missing, unknown or malformed gives Russian. */
export function textLocaleOf(value: unknown): TextLocale {
  return value === 'en' ? 'en' : 'ru';
}

export interface BuiltInWords {
  readonly head: Readonly<Record<BuiltInEvent, string>>;
  /** The words after the number and before the title, for events whose head is a sentence. */
  readonly tail: Readonly<Partial<Record<BuiltInEvent, string>>>;
  readonly fallbackTitle: string;
  readonly service: string;
  readonly environment: string;
  readonly started: string;
}

const words = (w: BuiltInWords): BuiltInWords => Object.freeze({ ...w, head: Object.freeze({ ...w.head }), tail: Object.freeze({ ...w.tail }) });

export const BUILT_IN_WORDS: Readonly<Record<TextLocale, BuiltInWords>> = Object.freeze({
  ru: words({
    head: {
      warning: 'Предупреждение',
      critical: 'Критический инцидент',
      escalation: 'Эскалация',
      recovery: 'Восстановлено',
      round_invalid: 'Проверка не работает: неверные данные раунда',
      // the number follows the head (" #N"), so the sentence reads: "Копия политики эскалации инцидента #N повреждена: ..."
      escalation_invalid: 'Копия политики эскалации инцидента',
    },
    tail: { escalation_invalid: ' повреждена, таймер эскалации остановлен, займитесь инцидентом вручную' },
    fallbackTitle: 'без названия',
    service: 'Сервис',
    environment: 'Окружение',
    started: 'Начало',
  }),
  en: words({
    head: {
      warning: 'Warning',
      critical: 'Critical incident',
      escalation: 'Escalation',
      recovery: 'Recovered',
      round_invalid: 'Check is not working: invalid round data',
      // a sentence like the Russian one (T-326): "The escalation policy copy of incident #N is corrupted, ..."
      escalation_invalid: 'The escalation policy copy of incident',
    },
    tail: { escalation_invalid: ' is corrupted, the escalation timer has stopped, handle the incident manually' },
    fallbackTitle: 'untitled',
    service: 'Service',
    environment: 'Environment',
    started: 'Started',
  }),
});

/** The title of a message whose own title is empty once made safe (blank, only control characters). */
export function fallbackTitleOf(locale: TextLocale): string {
  return BUILT_IN_WORDS[locale].fallbackTitle;
}

/** What a built-in text is about. Values come from the database of the company. */
export interface BuiltInFacts {
  readonly event: BuiltInEvent;
  readonly incidentNumber: number | null;
  readonly title: string;
  readonly envName: string | null;
  readonly serviceName: string | null;
  readonly startedAtMs: number | null;
  /** The recipient's users.locale; absent (a channel recipient has none) or not 'en' gives Russian. */
  readonly locale?: string | null | undefined;
}

/** The subject: fixed words and the title (or the fallback title), made safe by safeSubject as a whole; never empty. */
export function builtInSubject(facts: BuiltInFacts): string {
  const w = BUILT_IN_WORDS[textLocaleOf(facts.locale)];
  const number = facts.incidentNumber === null ? '' : ` #${facts.incidentNumber}`;
  const title = safeSubject(facts.title, MAX_SUBJECT_LENGTH) === '' ? w.fallbackTitle : facts.title;
  return safeSubject(`${w.head[facts.event]}${number}${w.tail[facts.event] ?? ''}: ${title}`, MAX_SUBJECT_LENGTH);
}

/** The built-in plain text: the subject, then the facts one per line; control, surrogate and bidi characters become spaces. */
export function builtInText(facts: BuiltInFacts): string {
  const w = BUILT_IN_WORDS[textLocaleOf(facts.locale)];
  const lines = [builtInSubject(facts)];
  if (facts.serviceName !== null) lines.push(`${w.service}: ${facts.serviceName}`);
  if (facts.envName !== null) lines.push(`${w.environment}: ${facts.envName}`);
  if (facts.startedAtMs !== null) lines.push(`${w.started}: ${new Date(facts.startedAtMs).toISOString()}`);
  return lines.map((line) => line.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, ' ')).join('\n');
}

// ---- default templates of the editor (N5) ----

/** Channels rendered from a template (a webhook carries a fixed JSON body). */
export const DEFAULT_TEMPLATE_CHANNELS: readonly TemplateChannel[] = ['telegram', 'email', 'push'];

/**
 * The template a company sees in the editor while it has never saved one: the built-in words as a template of the N5 variables, per
 * event, channel and language. Saved unchanged, it passes validateTemplate and renders the built-in lines, with two differences that
 * the template language cannot express: the start is given by the `datetime` filter (zone of the company) instead of an ISO instant
 * in UTC, and a blank title stays blank instead of the fallback title. The subject of an email and the title of a push are never
 * templated (they stay builtInSubject); the push template is the body below the title.
 * Null: no default exists for this event or channel (a digest is not rendered from a template; a webhook carries a fixed JSON body).
 */
export function defaultTemplate(event: string, channel: string, locale: unknown): string | null {
  const known = BUILT_IN_EVENTS.find((e) => e === event);
  const kind = DEFAULT_TEMPLATE_CHANNELS.find((c) => c === channel);
  if (known === undefined || kind === undefined) return null;
  const w = BUILT_IN_WORDS[textLocaleOf(locale)];
  const html = kind !== 'push';
  // the words are literal text of the template: escaped for the HTML channels like any literal
  const lit = (text: string): string => (html ? escapeHtml(text) : text);
  const head = `${lit(w.head[known])}{{#incident.id}} #{{incident.id}}{{/incident.id}}${lit(w.tail[known] ?? '')}: {{check.title}}`;
  // one line per fact, shown only when the fact is there (a section of its own variable), like the lines of builtInText
  const lines: readonly { readonly path: string; readonly text: string }[] = [
    { path: 'service.name', text: `${lit(w.service)}: {{service.name}}` },
    { path: 'env.name', text: `${lit(w.environment)}: {{env.name}}` },
    { path: 'incident.started_at', text: `${lit(w.started)}: {{incident.started_at | datetime}}` },
  ];
  const each = (line: (text: string, last: boolean) => string): string =>
    lines.map((l, i) => `{{#${l.path}}}${line(l.text, i === lines.length - 1)}{{/${l.path}}}`).join('');
  switch (kind) {
    case 'telegram':
      return `<b>${head}</b>${each((text) => `\n${text}`)}`;
    case 'email':
      return `<p><b>${head}</b></p>${each((text) => `\n<p>${text}</p>`)}`;
    case 'push':
      return each((text, last) => (last ? text : `${text}\n`));
  }
}
