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

function footer(page: PageFacts): string[] {
  return [
    '',
    `Страница статуса: ${page.url}`,
    `Отписаться от писем: ${page.unsubscribeUrl}`,
    '',
    '---',
  ];
}

function englishFooter(page: PageFacts): string[] {
  return ['', `Status page: ${page.url}`, `Unsubscribe: ${page.unsubscribeUrl}`];
}

export function updateTexts(page: PageFacts, update: UpdateFacts): StatusTexts {
  const state = STATES[update.state];
  const name = line(page.name, MAX_NAME);
  const message = body(update.message);
  const at = formatInstant(update.atMs, page.timeZone);
  return {
    subject: subjectOf('Обновление статуса', page.name, state.ru),
    text: [
      `Новое обновление на странице статуса «${name}».`,
      `Состояние: ${state.ru}`,
      `Время: ${at}`,
      '',
      message,
      ...footer(page),
      `A new update on the status page "${name}".`,
      `State: ${state.en}`,
      `Time: ${at}`,
      ...englishFooter(page),
    ].join('\n'),
  };
}

export function maintenanceTexts(page: PageFacts, planned: MaintenanceFacts): StatusTexts {
  const name = line(page.name, MAX_NAME);
  const title = line(planned.title, MAX_SUBJECT_LENGTH);
  const message = body(planned.message);
  const starts = formatInstant(planned.startsAtMs, page.timeZone);
  const ends = formatInstant(planned.endsAtMs, page.timeZone);
  return {
    subject: subjectOf('Плановые работы', page.name, planned.title),
    text: [
      `Запланированы работы, которые затронут страницу статуса «${name}».`,
      `Работы: ${title}`,
      `Начало: ${starts}`,
      `Окончание: ${ends}`,
      ...(message === '' ? [] : ['', message]),
      ...footer(page),
      `Scheduled maintenance affects the status page "${name}".`,
      `Maintenance: ${title}`,
      `Starts: ${starts}`,
      `Ends: ${ends}`,
      ...englishFooter(page),
    ].join('\n'),
  };
}
