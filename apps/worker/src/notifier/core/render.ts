// Texts of a message. The variables are a FIXED product list (core N5_VARIABLES): a tenant writes a template, never a variable name,
// and the context holds only the listed keys, so the renderer reads a bounded number of bounded values per render.
// A template that cannot be rendered (unknown variable, broken markup, empty result) is replaced by the built-in text and reported.
// Subjects go through core safeSubject; an empty one gets a fallback title, so the mailer's checkSubject never refuses it.
import { MAX_SUBJECT_LENGTH, N5_VARIABLES, renderTemplate, safeSubject, type TemplateContext } from '@dozor/core/notify';
import { EMAIL_BODY_LIMIT, MAX_VALUE_LENGTH } from './params.ts';
import type { MessageEvent, SwapEvent } from './payload.ts';

/** Line ends of a template become LF. The API calls this before it stores a template (T-061); the renderer calls it again. */
export function normaliseTemplate(source: string): string {
  return source.replace(/\r\n?/g, '\n');
}

/** What a message is about, as the texts need it. Values come from the database of the company. */
export interface MessageFacts {
  readonly event: MessageEvent;
  readonly incidentNumber: number | null;
  readonly title: string;
  readonly severity: 'warning' | 'critical';
  readonly envName: string | null;
  readonly serviceName: string | null;
  readonly startedAtMs: number | null;
  readonly timeZone: string;
  /** The recipient's users.locale; absent (a channel recipient has none) or not 'en' gives Russian. */
  readonly locale?: string | null | undefined;
}

/** Language of the built-in texts. Russian is the default: only an exact 'en' (users.locale) gives English. */
export type TextLocale = 'ru' | 'en';

/** The locale of a recipient from a stored value; missing, unknown or malformed gives Russian. */
export function textLocaleOf(value: unknown): TextLocale {
  return value === 'en' ? 'en' : 'ru';
}

interface BuiltInWords {
  readonly head: Readonly<Record<MessageEvent, string>>;
  /** The words after the number and before the title, for events whose head is a sentence. */
  readonly tail: Readonly<Partial<Record<MessageEvent, string>>>;
  readonly fallbackTitle: string;
  readonly service: string;
  readonly environment: string;
  readonly started: string;
}

const WORDS: Readonly<Record<TextLocale, BuiltInWords>> = {
  ru: {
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
  },
  en: {
    head: {
      warning: 'Warning',
      critical: 'Critical incident',
      escalation: 'Escalation',
      recovery: 'Recovered',
      round_invalid: 'Check is not working: invalid round data',
      escalation_invalid: 'Escalation policy copy of incident',
    },
    tail: { escalation_invalid: ' is damaged, the escalation timer is stopped, handle the incident manually' },
    fallbackTitle: 'untitled',
    service: 'Service',
    environment: 'Environment',
    started: 'Started',
  },
};

/** The title of a message whose own title is empty once made safe (blank, only control characters). Russian; see fallbackTitleOf. */
export const FALLBACK_TITLE = WORDS.ru.fallbackTitle;

export function fallbackTitleOf(locale: TextLocale): string {
  return WORDS[locale].fallbackTitle;
}

/** The subject: fixed words and the title (or the fallback title), made safe by core as a whole; never empty. */
export function subjectOf(facts: MessageFacts): string {
  const words = WORDS[textLocaleOf(facts.locale)];
  const number = facts.incidentNumber === null ? '' : ` #${facts.incidentNumber}`;
  const title = safeSubject(facts.title, MAX_SUBJECT_LENGTH) === '' ? words.fallbackTitle : facts.title;
  return safeSubject(`${words.head[facts.event]}${number}${words.tail[facts.event] ?? ''}: ${title}`, MAX_SUBJECT_LENGTH);
}

/** The context of a template: only the variables of the product list, from the facts. */
export function templateContext(facts: MessageFacts): TemplateContext {
  const context: Record<string, string | number | null> = {
    'env.name': facts.envName,
    'service.name': facts.serviceName,
    'check.title': facts.title,
    'incident.id': facts.incidentNumber,
    'incident.started_at': facts.startedAtMs,
  };
  const allowed = new Set(N5_VARIABLES);
  return Object.fromEntries(Object.entries(context).filter(([key]) => allowed.has(key)));
}

/** The built-in plain text: fixed words and the facts, one per line. */
export function builtInText(facts: MessageFacts): string {
  const words = WORDS[textLocaleOf(facts.locale)];
  const lines = [subjectOf(facts)];
  if (facts.serviceName !== null) lines.push(`${words.service}: ${facts.serviceName}`);
  if (facts.envName !== null) lines.push(`${words.environment}: ${facts.envName}`);
  if (facts.startedAtMs !== null) lines.push(`${words.started}: ${new Date(facts.startedAtMs).toISOString()}`);
  return lines.map((line) => line.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, ' ')).join('\n');
}

export interface EmailTexts {
  readonly subject: string;
  readonly text: string;
  /** The tenant's template, rendered; absent when there is none or it cannot be rendered. */
  readonly html?: string;
  /** Codes of the render problems, to be logged. */
  readonly problems: readonly string[];
}

export function emailTexts(facts: MessageFacts, template: string | null): EmailTexts {
  const subject = subjectOf(facts);
  const text = builtInText(facts);
  if (template === null) return { subject, text, problems: [] };
  const result = renderTemplate(normaliseTemplate(template), templateContext(facts), {
    channel: 'email',
    variables: N5_VARIABLES,
    timeZone: facts.timeZone,
    limit: EMAIL_BODY_LIMIT,
    maxValueLength: MAX_VALUE_LENGTH,
  });
  if (!result.ok) return { subject, text, problems: ['notifier.template_unrenderable', ...result.errors.map((e) => e.code)] };
  return { subject, text, html: result.text, problems: result.problems.map((p) => p.code) };
}

// ---- On-call swap notices (T-260) ----
// Built-in texts only (no tenant template exists for them), in the recipient's users.locale; instants in the recipient's users.timezone.
// Names come from users.name (nullable): a person without a name is "участник"/"a member", never an address.

/** What a swap notice is about, as the texts need it. */
export interface SwapNoticeFacts {
  readonly event: SwapEvent;
  /** The recipient is the person who asked (fromUserId); otherwise the person asked. Only `accepted` goes to both. */
  readonly toRequester: boolean;
  readonly scheduleName: string | null;
  readonly fromName: string | null;
  readonly toName: string | null;
  readonly startsAtMs: number;
  readonly endsAtMs: number;
  readonly timeZone: string;
  readonly locale?: string | null | undefined;
}

interface SwapWords {
  readonly head: (event: SwapEvent, toRequester: boolean, from: string, to: string) => string;
  readonly member: string;
  readonly schedule: string;
  readonly shift: string;
  readonly unnamedSchedule: string;
  readonly intl: string;
}

const SWAP_WORDS: Readonly<Record<TextLocale, SwapWords>> = {
  ru: {
    head: (event, toRequester, from, to) => {
      switch (event) {
        case 'oncall.swap.requested':
          return `Запрос на обмен сменой от ${from}`;
        case 'oncall.swap.accepted':
          return toRequester ? `Обмен сменой принят: ${to} дежурит вместо вас` : `Обмен сменой принят: вы дежурите вместо ${from}`;
        case 'oncall.swap.declined':
          return `Запрос на обмен сменой отклонён: ${to}`;
        case 'oncall.swap.cancelled':
          return `Запрос на обмен сменой отменён: ${from}`;
        case 'oncall.swap.expired':
          return `Запрос на обмен сменой истёк: смена началась, ${to} не ответил(а)`;
      }
    },
    member: 'участник',
    schedule: 'Расписание',
    shift: 'Смена',
    unnamedSchedule: 'без названия',
    intl: 'ru-RU',
  },
  en: {
    head: (event, toRequester, from, to) => {
      switch (event) {
        case 'oncall.swap.requested':
          return `Shift swap request from ${from}`;
        case 'oncall.swap.accepted':
          return toRequester ? `Shift swap accepted: ${to} is on call instead of you` : `Shift swap accepted: you are on call instead of ${from}`;
        case 'oncall.swap.declined':
          return `Shift swap request declined: ${to}`;
        case 'oncall.swap.cancelled':
          return `Shift swap request cancelled: ${from}`;
        case 'oncall.swap.expired':
          return `Shift swap request expired: the shift has started, ${to} did not answer`;
      }
    },
    member: 'a member',
    schedule: 'Schedule',
    shift: 'Shift',
    unnamedSchedule: 'untitled',
    intl: 'en-GB',
  },
};

/** Stored text as one safe line: controls, lone surrogates, line and paragraph separators and bidi controls become spaces; at most
 * MAX_VALUE_LENGTH code points. */
const oneLine = (value: string | null): string | null => {
  if (value === null) return null;
  // Line and paragraph separators (U+2028, U+2029) break a line as much as LF; the cut counts code points, so it never leaves half of
  // a surrogate pair (T-260 review m6).
  const line = Array.from(value.replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, ' ').trim())
    .slice(0, MAX_VALUE_LENGTH)
    .join('')
    .trim();
  return line === '' ? null : line;
};

/** An instant in the zone of the recipient; a zone the runtime does not know falls back to UTC (named). */
function instant(ms: number, timeZone: string, intl: string): string {
  const options = { dateStyle: 'medium', timeStyle: 'short' } as const;
  try {
    return `${new Intl.DateTimeFormat(intl, { ...options, timeZone }).format(ms)} (${timeZone})`;
  } catch {
    return `${new Intl.DateTimeFormat(intl, { ...options, timeZone: 'UTC' }).format(ms)} (UTC)`;
  }
}

/** Subject and plain text of a swap notice, in the recipient's language. */
export function swapNoticeTexts(facts: SwapNoticeFacts): { readonly subject: string; readonly text: string } {
  const words = SWAP_WORDS[textLocaleOf(facts.locale)];
  const from = oneLine(facts.fromName) ?? words.member;
  const to = oneLine(facts.toName) ?? words.member;
  const subject = safeSubject(words.head(facts.event, facts.toRequester, from, to), MAX_SUBJECT_LENGTH);
  const lines = [
    subject,
    `${words.schedule}: ${oneLine(facts.scheduleName) ?? words.unnamedSchedule}`,
    `${words.shift}: ${instant(facts.startsAtMs, facts.timeZone, words.intl)} — ${instant(facts.endsAtMs, facts.timeZone, words.intl)}`,
  ];
  return { subject, text: lines.join('\n') };
}
