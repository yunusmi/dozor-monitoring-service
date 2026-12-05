import { Timeline, TimelineRow } from '@dozor/ui/timeline-row';
import { useFormat } from '../../app/public';
import type { IncidentEventRecord } from './contract';
import { messages } from './messages';
import { noteText, num, str, strList } from './present';
import { clockText } from './text';

type Tone = 'plain' | 'key' | 'done';
type Key = Parameters<ReturnType<typeof messages.useT>>[0];

/** The text that is `string` for a known key, else null: an unknown source or reason is shown as sent, cleaned. */
function sourceKey(source: string): Key | null {
  switch (source) {
    case 'web': return 'srcWeb';
    case 'ios': return 'srcIos';
    case 'android': return 'srcAndroid';
    case 'telegram': return 'srcTelegram';
    default: return null;
  }
}

export interface EventsProps {
  readonly events: readonly IncidentEventRecord[];
  readonly number: number;
  readonly userId: string;
}

/** The chronology of A2 (time | dot | event). The readers of `data` are tolerant (source.ts, item 5); a missing field makes a line shorter. */
export function Events({ events, number, userId }: EventsProps) {
  const t = messages.useT();
  const f = useFormat();
  const when = (iso: string): string => {
    try { return f.time(iso); } catch { return iso; }
  };
  const stateText = (state: string | null): string | null => {
    const key: Key | null = state === 'investigating' ? 'stateInvestigating' : state === 'identified' ? 'stateIdentified' : state === 'monitoring' ? 'stateMonitoring' : state === 'resolved' ? 'stateResolved' : null;
    return key === null ? state : t(key);
  };
  const seconds = (ms: number | null): string | null => (ms === null ? null : clockText(Math.round(ms / 1000)));

  const row = (e: IncidentEventRecord): { title: string; detail: string | undefined; tone: Tone } => {
    const d: unknown = e.data;
    const mine = e.actor_id !== null && e.actor_id === userId;
    const join = (...parts: (string | null)[]): string | undefined => {
      const text = parts.filter((p): p is string => p !== null && p !== '').join(' · ');
      return text === '' ? undefined : text;
    };
    switch (e.type) {
      case 'opened':
        return { title: t('evOpened', { id: `INC-${String(number)}` }), detail: join(str(d, 'reason'), str(d, 'check')), tone: 'key' };
      case 'notified': {
        const who = str(d, 'recipient');
        return { title: who === null ? t('evNotified') : t('evNotifiedTo', { name: who }), detail: join(strList(d, 'channels').join(' · ')), tone: 'plain' };
      }
      case 'acked': {
        const src = str(d, 'source');
        const key = src === null ? null : sourceKey(src);
        const mtta = seconds(num(d, 'mtta_ms', 'mttaMs'));
        return {
          title: e.actor_id === null ? t('evAcked') : mine ? t('evAckedMe') : t('evAckedMember'),
          detail: join(key === null ? src : t(key), mtta === null ? null : t('mtta', { time: mtta }), t('evAckDetail')),
          tone: 'done',
        };
      }
      case 'escalated': {
        // the API writes `index`: the 0-based step of the plan that was notified (step 0 is the opening notification), so the level a person
        // counts is index + 1 (core/incidents/escalation.ts: data { index, trigger, restart? })
        const index = num(d, 'index');
        const level = index === null ? null : index + 1;
        return { title: level === null ? t('evEscalated') : t('evEscalatedLevel', { level }), detail: join(str(d, 'recipient')), tone: 'key' };
      }
      case 'note':
        return { title: mine ? t('evNoteMe') : t('evNote'), detail: noteText(d) || undefined, tone: 'plain' };
      case 'status_page':
        return { title: t('evStatusPage'), detail: join(stateText(str(d, 'state')), str(d, 'message')), tone: 'plain' };
      case 'resolved': {
        const reason = str(d, 'reason');
        const mttr = seconds(num(d, 'mttr_ms', 'mttrMs'));
        const why = reason === 'auto' ? t('evResolvedAuto') : reason === 'manual' ? t('evResolvedManual') : reason === 'orphaned' ? t('evResolvedOrphan') : reason === 'environment_archived' ? t('evResolvedEnvArchived') : null;
        return { title: t('evResolved'), detail: join(why, mttr === null ? null : t('mttr', { time: mttr })), tone: 'done' };
      }
      case 'grouped':
        return { title: t('evGrouped'), detail: join(str(d, 'title')), tone: 'plain' };
      default:
        return { title: t('evUnknown'), detail: join(str({ v: e.type }, 'v')), tone: 'plain' };
    }
  };

  return (
    <Timeline aria-label={t('timeline')} className="inc-timeline">
      {events.map((e) => {
        const r = row(e);
        return <TimelineRow key={e.id} time={when(e.at)} dateTime={e.at} tone={r.tone} title={r.title} detail={r.detail === undefined ? undefined : <span className="inc-detail">{r.detail}</span>} />;
      })}
    </Timeline>
  );
}
