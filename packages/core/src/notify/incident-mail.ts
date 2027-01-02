// The words of an incident email (T-557, DZ-41; design_handoffs/dozor-next/mails down, warn, esc, up): the subject says what happened
// ("Не отвечает: payments-api, production", no incident number), a hidden first line for the inbox, a label, the heading as a sentence,
// the reason (the error of the check in a person's words) and "Похоже, из-за …" only when the engine knows the cause, the facts with
// times in the recipient's zone, the label of the one button and why the mail came. No "Take it" in a mail (owner decision: mail filters
// open links on their own); the incident is taken on its page. The two pages of the admins with a built-in text only (round_invalid,
// escalation_invalid) keep their built-in subject. Only words: the links and the markup are the mailer's (@dozor/mailer/layout).
// Pure: no I/O, the current instant is an argument.
import { BUILT_IN_WORDS, type BuiltInEvent, builtInSubject, type TextLocale, textLocaleOf } from './builtin.ts';
import { MAX_SUBJECT_LENGTH, safeSubject } from './email.ts';
import { capCodePoints } from './sanitize.ts';
import { clockOf, dateOf, durationOf, ruPlural, whenOf, zoneOr } from './when.ts';

/** Why the recipient gets the mail. */
export const INCIDENT_MAIL_AUDIENCES = ['on_call', 'escalation', 'recovery', 'admins', 'channel'] as const;
export type IncidentMailAudience = (typeof INCIDENT_MAIL_AUDIENCES)[number];

export interface IncidentMailFacts {
  readonly event: BuiltInEvent;
  /** The recipient's users.locale; absent (a company channel) or not 'en' gives Russian. */
  readonly locale?: string | null | undefined;
  readonly audience: IncidentMailAudience;
  readonly title: string;
  readonly serviceName: string | null;
  readonly envName: string | null;
  readonly incidentNumber: number | null;
  readonly startedAtMs: number | null;
  /** When the incident was resolved; a recovery without one ends at `nowMs`. */
  readonly resolvedAtMs?: number | null | undefined;
  /** The instant the mail is made (the times say "today" relative to it). */
  readonly nowMs: number;
  /** The recipient's zone (a company channel: the company's); unknown gives UTC. */
  readonly timeZone: string;
  /** What the check saw, in the recipient's words (the last error of the check); absent: no reason line. */
  readonly reason?: string | null | undefined;
  /** The name the engine grouped this incident under (the failure it depends on); absent: no "Похоже, из-за" line. */
  readonly likelyCause?: string | null | undefined;
  /** Who took the incident (users.name); absent: no fact. */
  readonly handledBy?: string | null | undefined;
  /** How many other incidents were grouped under this one. */
  readonly alsoAffected?: number | null | undefined;
  /** The mail has a link to the incident (PUBLIC_URL is known): the button and the note under it. */
  readonly hasLink: boolean;
}

export type MailToneWord = 'danger' | 'warning' | 'ok';

export interface IncidentMailWords {
  readonly subject: string;
  readonly preheader: string;
  readonly badge: { readonly text: string; readonly tone: MailToneWord };
  readonly heading: string;
  readonly lead: readonly string[];
  readonly facts: readonly { readonly label: string; readonly value: string }[];
  /** The label of the button to the incident; null: no button (no link, or a page about no incident). */
  readonly button: string | null;
  readonly note: string | null;
  readonly footer: string;
  /** The label of the link to the personal settings (shown to a person, not to a company channel). */
  readonly settings: string;
}

/** The longest value of the company (a name, a reason) in a mail, in code points. */
export const MAIL_VALUE_LENGTH = 300;

/** A value of the company as one line: controls, lone surrogates, separators and bidi controls become spaces; capped; null when blank. */
export function mailValue(value: string | null | undefined, max: number = MAIL_VALUE_LENGTH): string | null {
  if (typeof value !== 'string') return null;
  const line = value.replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return line === '' ? null : capCodePoints(line, max);
}

interface Words {
  readonly badge: Readonly<Record<'critical' | 'warning' | 'escalation' | 'recovery' | 'admin', string>>;
  readonly down: (name: string) => string;
  readonly downFor: (name: string, d: string) => string;
  readonly warn: (name: string) => string;
  readonly up: (name: string) => string;
  readonly subjectDown: (place: string) => string;
  readonly subjectWarn: (place: string) => string;
  readonly subjectEsc: (name: string, d: string) => string;
  readonly subjectUp: (name: string, d: string) => string;
  readonly likely: (cause: string) => string;
  readonly nobodyTook: string;
  readonly wasDown: (d: string, from: string, to: string) => string;
  readonly since: (clock: string) => string;
  readonly fromTo: (from: string, to: string) => string;
  readonly nothingToDo: string;
  readonly started: string;
  readonly environment: string;
  readonly check: string;
  readonly handledBy: string;
  readonly alsoAffected: string;
  readonly more: (n: number) => string;
  readonly open: string;
  readonly whatHappened: string;
  readonly takeNote: string;
  readonly why: Readonly<Record<IncidentMailAudience | 'warning', string>>;
  readonly settings: string;
}

const WORDS: Readonly<Record<TextLocale, Words>> = {
  ru: {
    badge: { critical: 'Сбой', warning: 'Предупреждение', escalation: 'Никто не взял', recovery: 'Снова работает', admin: 'Нужна помощь' },
    down: (name) => `${name} не отвечает`,
    downFor: (name, d) => `${name} не отвечает ${d}`,
    warn: (name) => `${name} работает с проблемами`,
    up: (name) => `${name} снова работает`,
    subjectDown: (place) => `Не отвечает: ${place}`,
    subjectWarn: (place) => `Предупреждение: ${place}`,
    subjectEsc: (name, d) => `Никто не взял: ${name} не отвечает ${d}`,
    subjectUp: (name, d) => `Снова работает: ${name}, не отвечал ${d}`,
    likely: (cause) => `Похоже, из-за ${cause}`,
    nobodyTook: 'Инцидент пока никто не взял, поэтому Dozor пишет вам',
    wasDown: (d, from, to) => `Не отвечал ${d}, с ${from} до ${to}`,
    since: (clock) => `с ${clock}`,
    fromTo: (from, to) => `С ${from} до ${to}`,
    nothingToDo: 'Делать ничего не нужно',
    started: 'Началось',
    environment: 'Окружение',
    check: 'Проверка',
    handledBy: 'Кто чинил',
    alsoAffected: 'Затронуло',
    more: (n) => `ещё ${n} ${ruPlural(n, 'сервис', 'сервиса', 'сервисов')}`,
    open: 'Открыть инцидент',
    whatHappened: 'Посмотреть, что было',
    takeNote: 'Взять инцидент можно на этой странице, в приложении или в Telegram',
    why: {
      on_call: 'Вы получили письмо, потому что сейчас ваша смена',
      warning: 'Вы получили письмо, потому что вам приходят предупреждения',
      escalation: 'Вы получили письмо, потому что вы следующий в очереди',
      recovery: 'Вы получили письмо, потому что вам приходил алерт об этом сбое',
      admins: 'Вы получили письмо, потому что вы администратор этого окружения',
      channel: 'Письмо пришло, потому что этот адрес получает алерты компании',
    },
    settings: 'Настроить письма',
  },
  en: {
    badge: { critical: 'Outage', warning: 'Warning', escalation: 'Nobody took it', recovery: 'Recovered', admin: 'Needs attention' },
    down: (name) => `${name} is down`,
    downFor: (name, d) => `${name} is down for ${d}`,
    warn: (name) => `${name} has a problem`,
    up: (name) => `${name} is working again`,
    subjectDown: (place) => `Down: ${place}`,
    subjectWarn: (place) => `Warning: ${place}`,
    subjectEsc: (name, d) => `Nobody took it: ${name} is down for ${d}`,
    subjectUp: (name, d) => `Recovered: ${name}, was down for ${d}`,
    likely: (cause) => `Likely because of ${cause}`,
    nobodyTook: 'Nobody has taken the incident yet, so Dozor is writing to you',
    wasDown: (d, from, to) => `It was down for ${d}, from ${from} to ${to}`,
    since: (clock) => `since ${clock}`,
    fromTo: (from, to) => `From ${from} to ${to}`,
    nothingToDo: 'Nothing to do',
    started: 'Started',
    environment: 'Environment',
    check: 'Check',
    handledBy: 'Handled by',
    alsoAffected: 'Also affected',
    more: (n) => `${n} more ${n === 1 ? 'service' : 'services'}`,
    open: 'Open the incident',
    whatHappened: 'See what happened',
    takeNote: 'You can take the incident on that page, in the app or in Telegram',
    why: {
      on_call: 'You got this because you are on call now',
      warning: 'You got this because you receive warnings',
      escalation: 'You got this because you are next in line',
      recovery: 'You got this because you were alerted about this outage',
      admins: 'You got this because you are an admin of this environment',
      channel: 'This came because this address gets the alerts of the company',
    },
    settings: 'Email settings',
  },
};

/** The sentence ends without a dot in mails/ ("Приходит 503 вместо 200. Похоже, из-за базы"): the reason gets one only before more text. */
const sentence = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`);

/** The words of an incident email in the recipient's language. */
export function incidentMailWords(facts: IncidentMailFacts): IncidentMailWords {
  const locale = textLocaleOf(facts.locale);
  const w = WORDS[locale];
  const zone = zoneOr(facts.timeZone);
  const name = mailValue(facts.serviceName) ?? mailValue(facts.title) ?? BUILT_IN_WORDS[locale].fallbackTitle;
  const title = mailValue(facts.title);
  const env = mailValue(facts.envName);
  const reason = mailValue(facts.reason);
  const cause = mailValue(facts.likelyCause);
  const handledBy = mailValue(facts.handledBy);
  const started = facts.startedAtMs;
  const place = env === null ? name : `${name}, ${env}`;
  const subject = (text: string): string => safeSubject(text, MAX_SUBJECT_LENGTH);
  const facts_: { label: string; value: string }[] = [];
  if (started !== null) facts_.push({ label: w.started, value: whenOf(started, facts.nowMs, zone, locale) });
  if (env !== null) facts_.push({ label: w.environment, value: env });
  if (title !== null && title !== name) facts_.push({ label: w.check, value: title });
  const why = (key: IncidentMailAudience | 'warning'): string => w.why[facts.audience === 'channel' ? 'channel' : key];
  const lead = reason === null ? (cause === null ? [] : [w.likely(cause)]) : [cause === null ? reason : `${sentence(reason)} ${w.likely(cause)}`];
  const link = facts.hasLink;

  switch (facts.event) {
    case 'critical':
    case 'warning': {
      const critical = facts.event === 'critical';
      const since = started === null ? null : w.since(clockOf(started, zone));
      const head = [reason, since].filter((s): s is string => s !== null).join(reason === null ? '' : ', ');
      return {
        subject: subject(critical ? w.subjectDown(place) : w.subjectWarn(place)),
        preheader: head === '' ? place : head.charAt(0).toUpperCase() + head.slice(1),
        badge: critical ? { text: w.badge.critical, tone: 'danger' } : { text: w.badge.warning, tone: 'warning' },
        heading: critical ? w.down(name) : w.warn(name),
        lead,
        facts: facts_,
        button: link ? w.open : null,
        note: link ? w.takeNote : null,
        footer: why(critical ? 'on_call' : 'warning'),
        settings: w.settings,
      };
    }
    case 'escalation': {
      const d = durationOf(started === null ? 0 : facts.nowMs - started, locale);
      return {
        subject: subject(w.subjectEsc(name, d)),
        preheader: reason ?? w.nobodyTook,
        badge: { text: w.badge.escalation, tone: 'danger' },
        heading: w.downFor(name, d),
        lead: [w.nobodyTook, ...lead],
        facts: facts_,
        button: link ? w.open : null,
        note: link ? w.takeNote : null,
        footer: why('escalation'),
        settings: w.settings,
      };
    }
    case 'recovery': {
      const end = typeof facts.resolvedAtMs === 'number' ? facts.resolvedAtMs : facts.nowMs;
      const d = durationOf(started === null ? 0 : end - started, locale);
      // the same local day: the clocks only; otherwise the dates too
      const sameDay = started !== null && dateOf(started, facts.nowMs, zone, locale) === dateOf(end, facts.nowMs, zone, locale);
      const stamp = (ms: number): string => {
        const clock = clockOf(ms, zone);
        if (sameDay) return clock;
        const date = dateOf(ms, facts.nowMs, zone, locale);
        return locale === 'ru' ? `${date} ${clock}` : `${date}, ${clock}`;
      };
      const from = started === null ? null : stamp(started);
      const to = stamp(end);
      const more = typeof facts.alsoAffected === 'number' && Number.isSafeInteger(facts.alsoAffected) && facts.alsoAffected > 0 ? facts.alsoAffected : null;
      return {
        subject: subject(w.subjectUp(name, d)),
        preheader: from === null ? w.nothingToDo : `${w.fromTo(from, to)}. ${w.nothingToDo}`,
        badge: { text: w.badge.recovery, tone: 'ok' },
        heading: w.up(name),
        lead: from === null ? [] : [w.wasDown(d, from, to)],
        facts: [
          ...(env === null ? [] : [{ label: w.environment, value: env }]),
          ...(handledBy === null ? [] : [{ label: w.handledBy, value: handledBy }]),
          ...(more === null ? [] : [{ label: w.alsoAffected, value: w.more(more) }]),
        ],
        button: link ? w.whatHappened : null,
        note: null,
        footer: why('recovery'),
        settings: w.settings,
      };
    }
    case 'round_invalid':
    case 'escalation_invalid': {
      // the pages of the admins keep their built-in subject (T-334 words); they are about a broken check or policy copy, not a failure
      const builtIn = builtInSubject({ ...facts, locale });
      return {
        subject: builtIn,
        preheader: place,
        badge: { text: w.badge.admin, tone: 'danger' },
        heading: builtIn,
        lead: [],
        facts: [...(mailValue(facts.serviceName) === null ? [] : [{ label: BUILT_IN_WORDS[locale].service, value: name }]), ...facts_],
        button: link && facts.event === 'escalation_invalid' ? w.open : null,
        note: null,
        footer: why('admins'),
        settings: w.settings,
      };
    }
  }
}
