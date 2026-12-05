// Texts of a message. The variables are a FIXED product list (core N5_VARIABLES): a tenant writes a template, never a variable name,
// and the context holds only the listed keys, so the renderer reads a bounded number of bounded values per render.
// A template that cannot be rendered (unknown variable, broken markup, empty result) is replaced by the built-in text and reported.
// Subjects go through core safeSubject; an empty one gets a fallback title, so the mailer's checkSubject never refuses it.
import { MAX_SUBJECT_LENGTH, N5_VARIABLES, renderTemplate, safeSubject, type TemplateContext } from '@dozor/core/notify';
import { EMAIL_BODY_LIMIT, MAX_VALUE_LENGTH } from './params.ts';
import type { MessageEvent } from './payload.ts';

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
}

const HEAD: Readonly<Record<MessageEvent, string>> = {
  warning: 'Предупреждение',
  critical: 'Критический инцидент',
  escalation: 'Эскалация',
  recovery: 'Восстановлено',
  round_invalid: 'Проверка не работает: неверные данные раунда',
  // the number follows the head (" #N"), so the sentence reads: "Копия политики эскалации инцидента #N повреждена: ..."
  escalation_invalid: 'Копия политики эскалации инцидента',
};

/** The words after the number and before the title, for events whose head is a sentence. */
const TAIL: Readonly<Partial<Record<MessageEvent, string>>> = {
  escalation_invalid: ' повреждена, таймер эскалации остановлен, займитесь инцидентом вручную',
};

/** The title of a message whose own title is empty once made safe (blank, only control characters). */
export const FALLBACK_TITLE = 'без названия';

/** The subject: fixed words and the title (or the fallback title), made safe by core as a whole; never empty. */
export function subjectOf(facts: MessageFacts): string {
  const number = facts.incidentNumber === null ? '' : ` #${facts.incidentNumber}`;
  const title = safeSubject(facts.title, MAX_SUBJECT_LENGTH) === '' ? FALLBACK_TITLE : facts.title;
  return safeSubject(`${HEAD[facts.event]}${number}${TAIL[facts.event] ?? ''}: ${title}`, MAX_SUBJECT_LENGTH);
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
  const lines = [subjectOf(facts)];
  if (facts.serviceName !== null) lines.push(`Сервис: ${facts.serviceName}`);
  if (facts.envName !== null) lines.push(`Окружение: ${facts.envName}`);
  if (facts.startedAtMs !== null) lines.push(`Начало: ${new Date(facts.startedAtMs).toISOString()}`);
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
