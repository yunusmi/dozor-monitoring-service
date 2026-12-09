// Texts of the scheduled sends (T-328): built-in only (no tenant template exists for them), plain text, in the recipient's language
// (users.locale: exactly 'en' is English, anything else Russian, DECISIONS T-264). A company channel (the digest route) has no person and
// gets Russian. Names of the company (environments, services, hosts, schedules, SLOs) go through core safeSubject: one safe line each.
// The delivery (T-340) calls these with the payload it read and the facts it reads at send time.
import { MAX_SUBJECT_LENGTH, safeSubject } from '@dozor/core/notify';
import { textLocaleOf, type TextLocale } from '../core/render.ts';
import { formatInstant } from '../status/render.ts';
import type { DigestNotify, EnvDigest, ShiftReminder, SloBurn, SslEntry, Tally } from './payload.ts';

export interface Texts {
  readonly subject: string;
  readonly text: string;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_NAME = 120;
const MAX_HOST = 253;

/** A name of the company as one safe line; empty is `fallback`. */
const named = (value: string | null, fallback: string, max = MAX_NAME): string => {
  const line = value === null ? '' : safeSubject(value, max);
  return line === '' ? fallback : line;
};

/** 14.25 -> "14.3" (ru "14,3"); whole numbers without a fraction; 100 and more without a fraction. */
function decimal(n: number, locale: TextLocale): string {
  const rounded = n >= 100 ? Math.round(n) : Math.round(n * 10) / 10;
  const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return locale === 'ru' ? text.replace('.', ',') : text;
}

/** The Russian word after a number of days: 1 день, 3 дня, 5 дней, 11 дней, 21 день. */
function ruDays(n: number): string {
  const tens = n % 100;
  const ones = n % 10;
  if (tens >= 11 && tens <= 14) return 'дней';
  if (ones === 1) return 'день';
  return ones >= 2 && ones <= 4 ? 'дня' : 'дней';
}

/** A look-back window: whole days from 2 days up, else hours. */
function span(ms: number, locale: TextLocale): string {
  if (ms >= 2 * DAY_MS && ms % DAY_MS === 0) {
    const days = ms / DAY_MS;
    return locale === 'ru' ? `${String(days)} ${ruDays(days)}` : `${String(days)} days`;
  }
  const hours = Math.round((ms / HOUR_MS) * 10) / 10;
  return locale === 'ru' ? `${decimal(hours, locale)} ч` : `${decimal(hours, locale)} h`;
}

/** 2026-12-09 -> 09.12.2026 (ru) or 2026-12-09 (en). */
function dateOf(date: string, locale: TextLocale): string {
  const [y, m, d] = date.split('-');
  return locale === 'ru' && y !== undefined && m !== undefined && d !== undefined ? `${d}.${m}.${y}` : date;
}

// ---- digest ----

interface DigestWords {
  readonly subject: (date: string) => string;
  readonly summary: (env: string, date: string) => string;
  readonly services: string;
  readonly infrastructure: string;
  readonly resources: string;
  readonly down: (section: string, names: string, more: number) => string;
  readonly sslFine: (total: number) => string;
  readonly sslNone: string;
  readonly ssl: (entries: string, more: number) => string;
  readonly sslEntry: (e: SslEntry, host: string) => string;
  readonly alerts: (total: number, critical: number, open: number) => string;
  readonly noEnvs: string;
  readonly moreEnvs: (n: number) => string;
  readonly sloHead: string;
  readonly sloLine: (name: string, rate: string, factor: string, window: string) => string;
  readonly moreSlo: (n: number) => string;
  readonly sloSkipped: (n: number) => string;
  readonly sloUnavailable: string;
  readonly unnamed: string;
}

const more = (n: number, ru: boolean): string => (n > 0 ? (ru ? ` и ещё ${String(n)}` : ` and ${String(n)} more`) : '');

const DIGEST_WORDS: Readonly<Record<TextLocale, DigestWords>> = {
  ru: {
    subject: (date) => `Дайджест Dozor за ${date}`,
    summary: (env, date) => `${env} — сводка за ${date}`,
    services: 'Сервисы',
    infrastructure: 'Инфраструктура',
    resources: 'Ресурсы серверов',
    down: (section, names, n) => `${section}, не работают: ${names}${more(n, true)}`,
    sslFine: (total) => `SSL: все ${String(total)} в норме`,
    sslNone: 'SSL: проверок нет',
    ssl: (entries, n) => `SSL: ${entries}${more(n, true)}`,
    sslEntry: (e, host) => {
      if (e.level === 'no_data') return `${host} — нет данных`;
      if (e.level === 'failed') return `${host} — ошибка проверки`;
      if (e.daysLeft === null) return `${host} — срок неизвестен`;
      return e.daysLeft < 0 ? `${host} — истёк` : `${host} — ${String(e.daysLeft)} дн.`;
    },
    alerts: (total, critical, open) => `Алерты за 24 ч: ${String(total)} · критичных ${String(critical)} · открытых ${String(open)}`,
    noEnvs: 'Окружений нет.',
    moreEnvs: (n) => `Ещё окружений: ${String(n)}`,
    sloHead: 'SLO — бюджет ошибок сгорает быстрее нормы:',
    sloLine: (name, rate, factor, window) => `- «${name}»: ×${rate} за ${window} (порог ×${factor})`,
    moreSlo: (n) => `- и ещё ${String(n)}`,
    sloSkipped: (n) => `SLO не проверены: ${String(n)}`,
    sloUnavailable: 'SLO: данные недоступны, предупреждения о бюджете ошибок не проверены.',
    unnamed: 'без названия',
  },
  en: {
    subject: (date) => `Dozor digest for ${date}`,
    summary: (env, date) => `${env} — summary for ${date}`,
    services: 'Services',
    infrastructure: 'Infrastructure',
    resources: 'Server resources',
    down: (section, names, n) => `${section}, down: ${names}${more(n, false)}`,
    sslFine: (total) => `SSL: all ${String(total)} fine`,
    sslNone: 'SSL: no checks',
    ssl: (entries, n) => `SSL: ${entries}${more(n, false)}`,
    sslEntry: (e, host) => {
      if (e.level === 'no_data') return `${host} — no data`;
      if (e.level === 'failed') return `${host} — check failed`;
      if (e.daysLeft === null) return `${host} — expiry unknown`;
      return e.daysLeft < 0 ? `${host} — expired` : `${host} — ${String(e.daysLeft)} d`;
    },
    alerts: (total, critical, open) => `Alerts in 24 h: ${String(total)} · critical ${String(critical)} · open ${String(open)}`,
    noEnvs: 'No environments.',
    moreEnvs: (n) => `More environments: ${String(n)}`,
    sloHead: 'SLO — the error budget burns faster than allowed:',
    sloLine: (name, rate, factor, window) => `- "${name}": ×${rate} over ${window} (threshold ×${factor})`,
    moreSlo: (n) => `- and ${String(n)} more`,
    sloSkipped: (n) => `SLOs not checked: ${String(n)}`,
    sloUnavailable: 'SLO: data unavailable, error budget warnings were not checked.',
    unnamed: 'untitled',
  },
};

const TALLIES = ['services', 'infrastructure', 'resources'] as const;

function envLines(env: EnvDigest, date: string, w: DigestWords): string[] {
  const lines = [w.summary(named(env.name, w.unnamed), date)];
  const tallies = TALLIES.flatMap((s) => {
    const t: Tally | undefined = env[s];
    return t === undefined ? [] : [{ label: w[s], t }];
  });
  if (tallies.length > 0) lines.push(tallies.map(({ label, t }) => `${label} ${String(t.total - t.down)}/${String(t.total)}`).join(' · '));
  for (const { label, t } of tallies) {
    if (t.down === 0) continue;
    const names = t.downNames.map((n) => named(n, w.unnamed)).join(', ');
    lines.push(w.down(label, names === '' ? '—' : names, t.down - t.downNames.length));
  }
  if (env.ssl !== undefined) {
    const s = env.ssl;
    if (s.total === 0) lines.push(w.sslNone);
    else if (s.attention === 0) lines.push(w.sslFine(s.total));
    else lines.push(w.ssl(s.entries.map((e) => w.sslEntry(e, named(e.host, '?', MAX_HOST))).join('; '), s.attention - s.entries.length));
  }
  if (env.alerts !== undefined) lines.push(w.alerts(env.alerts.total, env.alerts.critical, env.alerts.open));
  return lines;
}

/** The digest of a company in one language. */
export function digestTexts(d: DigestNotify, locale?: unknown): Texts {
  const lang = textLocaleOf(locale);
  const w = DIGEST_WORDS[lang];
  const date = dateOf(d.date, lang);
  const subject = safeSubject(w.subject(date), MAX_SUBJECT_LENGTH);
  const blocks: string[][] = d.envs.map((env) => envLines(env, date, w));
  if (d.envs.length === 0) blocks.push([w.noEnvs]);
  if (d.moreEnvs > 0) blocks.push([w.moreEnvs(d.moreEnvs)]);
  if (d.sloWarnings.length > 0) {
    const lines = [w.sloHead];
    for (const s of d.sloWarnings) lines.push(w.sloLine(named(s.name, w.unnamed), decimal(s.rate, lang), decimal(s.factor, lang), span(s.windowMs, lang)));
    if (d.moreSloWarnings > 0) lines.push(w.moreSlo(d.moreSloWarnings));
    blocks.push(lines);
  }
  if (d.sloUnavailable) blocks.push([w.sloUnavailable]);
  else if (d.sloSkipped > 0) blocks.push([w.sloSkipped(d.sloSkipped)]);
  return { subject, text: blocks.map((b) => b.join('\n')).join('\n\n') };
}

// ---- shift reminder ----

export interface ShiftReminderFacts {
  readonly reminder: ShiftReminder;
  /** schedules.name at send time; null when unknown. */
  readonly scheduleName: string | null;
  /** The zone the start is shown in: the recipient's users.timezone (as the swap notices), else the schedule's. */
  readonly timeZone: string;
  readonly locale?: unknown;
}

/** The reminder to one person, in their language. */
export function shiftReminderTexts(f: ShiftReminderFacts): Texts {
  const ru = textLocaleOf(f.locale) === 'ru';
  const when = formatInstant(f.reminder.shiftStart, f.timeZone);
  const schedule = named(f.scheduleName, ru ? 'без названия' : 'untitled');
  const layer = f.reminder.layer === 'primary' ? (ru ? 'основной' : 'primary') : ru ? 'резервный' : 'secondary';
  const subject = safeSubject(ru ? `Напоминание: ваша смена дежурства начинается ${when}` : `Reminder: your on-call shift starts ${when}`, MAX_SUBJECT_LENGTH);
  const lines = ru
    ? [subject, `Расписание: ${schedule}`, `Слой: ${layer}`, `Начало смены: ${when}`]
    : [subject, `Schedule: ${schedule}`, `Layer: ${layer}`, `Shift starts: ${when}`];
  return { subject, text: lines.join('\n') };
}

// ---- SLO burn ----

export interface SloBurnFacts {
  readonly burn: SloBurn;
  /** slos.name at send time; null when unknown. */
  readonly sloName: string | null;
  /** The zone the instant is shown in: the recipient's users.timezone for a person, the company zone (orgs.timezone) for a channel. */
  readonly timeZone: string;
  readonly locale?: unknown;
}

/** A critical burn alert, in the recipient's language (Russian for a company channel). */
export function sloBurnTexts(f: SloBurnFacts): Texts {
  const lang = textLocaleOf(f.locale);
  const ru = lang === 'ru';
  const b = f.burn;
  const name = named(f.sloName, ru ? 'без названия' : 'untitled');
  const rate = decimal(b.rate, lang);
  const window = span(b.windowMs, lang);
  const subject = safeSubject(
    ru ? `Critical: SLO «${name}» — бюджет ошибок сгорает ×${rate} за ${window}` : `Critical: SLO "${name}" — error budget burning ×${rate} over ${window}`,
    MAX_SUBJECT_LENGTH,
  );
  const lines = ru
    ? [subject, `Порог: ×${decimal(b.factor, lang)} за ${window}`, `Неудачных событий: ${String(b.bad)} из ${String(b.total)}`, `На ${formatInstant(b.at, f.timeZone)}`]
    : [subject, `Threshold: ×${decimal(b.factor, lang)} over ${window}`, `Bad events: ${String(b.bad)} of ${String(b.total)}`, `As of ${formatInstant(b.at, f.timeZone)}`];
  return { subject, text: lines.join('\n') };
}
