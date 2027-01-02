// Texts of a message. The variables are a FIXED product list (core N5_VARIABLES): a tenant writes a template, never a variable name,
// and the context holds only the listed keys, so the renderer reads a bounded number of bounded values per render.
// A template that cannot be rendered (unknown variable, broken markup, empty result) is replaced by the built-in text and reported.
// Subjects go through core safeSubject; an empty one gets a fallback title, so the mailer's checkSubject never refuses it.
// The built-in words, subject and text are those of core notify/builtin.ts (T-334), the one source the API also shows as the default
// template of the editor; this module only binds them to the facts of a message.
import {
  BUILT_IN_WORDS,
  builtInSubject,
  builtInText as coreBuiltInText,
  MAX_SUBJECT_LENGTH,
  N5_VARIABLES,
  renderTemplate,
  safeSubject,
  type TemplateContext,
  type TextLocale,
  textLocaleOf,
} from '@dozor/core/notify';
import { localizedComparison } from '@dozor/core/checks';
import { personErrorText } from '../../checks/result.ts';
import { EMAIL_BODY_LIMIT, MAX_VALUE_LENGTH } from './params.ts';
import type { MessageEvent, SwapEvent } from './payload.ts';

export { fallbackTitleOf, type TextLocale, textLocaleOf } from '@dozor/core/notify';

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
  /**
   * T-431: check_results.error of the incident's last failure as stored (load.ts LAST_FAILURE_JOINS); absent or null (no failing result,
   * no incident): {{check.error}} is empty.
   */
  readonly checkError?: string | null | undefined;
  /** checks.kind of the incident's check, for the words of a denial; absent or null: the words of the token kinds. */
  readonly checkKind?: string | null | undefined;
}

/** The title of a message whose own title is empty once made safe (blank, only control characters). Russian; see fallbackTitleOf. */
export const FALLBACK_TITLE = BUILT_IN_WORDS.ru.fallbackTitle;

/** The subject: fixed words and the title (or the fallback title), made safe by core as a whole; never empty. */
export function subjectOf(facts: MessageFacts): string {
  return builtInSubject({ ...facts, title: localizedComparison(facts.title, facts.locale) });
}

/**
 * The context of a template: only the variables of the product list, from the facts. {{check.error}} is the stored error as a person
 * reads it in the recipient's language (personErrorText: a denial becomes its words, anything else stays as stored); the renderer bounds
 * and escapes it per channel like every other value.
 */
export function templateContext(facts: MessageFacts): TemplateContext {
  const context: Record<string, string | number | null> = {
    'env.name': facts.envName,
    'service.name': facts.serviceName,
    'check.title': localizedComparison(facts.title, facts.locale),
    'check.error': personErrorText(facts.checkError ?? null, facts.checkKind ?? null, facts.locale),
    'incident.id': facts.incidentNumber,
    'incident.started_at': facts.startedAtMs,
  };
  const allowed = new Set(N5_VARIABLES);
  return Object.fromEntries(Object.entries(context).filter(([key]) => allowed.has(key)));
}

/** The built-in plain text: fixed words and the facts, one per line. */
export function builtInText(facts: MessageFacts): string {
  return coreBuiltInText({ ...facts, title: localizedComparison(facts.title, facts.locale) });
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
