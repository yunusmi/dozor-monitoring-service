import type { messages } from './messages';
import type { IncidentContext, SectionKey } from './source';

type T = ReturnType<typeof messages.useT>;
export type MessageKey = Parameters<T>[0];

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SECTION_LABEL: Readonly<Record<SectionKey, MessageKey>> = {
  summary: 'sectionSummary',
  impact: 'sectionImpact',
  rootCause: 'sectionRootCause',
  resolution: 'sectionResolution',
  lessons: 'sectionLessons',
};

export function statusKey(status: string): MessageKey {
  switch (status) {
    case 'draft': return 'statusDraft';
    case 'review': return 'statusReview';
    case 'published': return 'statusPublished';
    default: return 'statusUnknown';
  }
}

const EVENT_KEY: Readonly<Record<string, MessageKey>> = {
  opened: 'evOpened',
  notified: 'evNotified',
  acked: 'evAcked',
  escalated: 'evEscalated',
  note: 'evNote',
  status_page: 'evStatusPage',
  resolved: 'evResolved',
  grouped: 'evGrouped',
};
export const eventKey = (type: string): MessageKey => EVENT_KEY[type] ?? 'evOther';

const ms = (iso: string): number => new Date(iso).getTime();

/** Whole minutes between two instants, or null when either is unreadable or the order is wrong. */
export function minutesBetween(from: string, to: string | null): number | null {
  if (to === null) return null;
  const d = ms(to) - ms(from);
  return Number.isFinite(d) && d >= 0 ? Math.round(d / 60_000) : null;
}

export function durationText(t: T, minutes: number): string {
  return minutes >= 60 ? t('durHour', { hours: Math.floor(minutes / 60), minutes: minutes % 60 }) : t('durMin', { count: minutes });
}

/** MTTA as m:ss, like the mockup (1:12). */
export function mttaText(ctx: IncidentContext): string | null {
  if (ctx.ackedAt === null) return null;
  const d = ms(ctx.ackedAt) - ms(ctx.startedAt);
  if (!Number.isFinite(d) || d < 0) return null;
  const total = Math.round(d / 1000);
  return `${String(Math.floor(total / 60))}:${String(total % 60).padStart(2, '0')}`;
}
