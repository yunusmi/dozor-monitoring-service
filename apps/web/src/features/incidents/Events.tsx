import { Timeline, TimelineRow } from '@dozor/ui/timeline-row';
import { useFormat } from '../../app/public';
import type { IncidentEventRecord } from './contract';
import { messages } from './messages';
import type { Person } from './people';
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
  /** Who an actor id is (people.ts). Default: "you" for the signed-in member, "a member" for anybody else. */
  readonly who?: ((id: string) => Person) | undefined;
  /** The name of a service by id (the dependency graph), for a `grouped` event; null when unknown. */
  readonly serviceName?: ((id: string) => string | null) | undefined;
}

/** The chronology of A2 (time | dot | event). The readers of `data` are tolerant (source.ts, item 5); a missing field makes a line shorter. */
export function Events({ events, number, userId, who, serviceName }: EventsProps) {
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

  const personOfId = (id: string): Person => (who !== undefined ? who(id) : id === userId ? { kind: 'me' } : { kind: 'unknown' });
  /** The name in the middle of a line; null when nothing is known (the line then stays as it was). */
  const inline = (p: Person): string | null => (p.kind === 'me' ? t('personYou') : p.kind === 'named' ? p.name : p.kind === 'former' ? t('personFormer') : null);

  const row = (e: IncidentEventRecord): { title: string; detail: string | undefined; tone: Tone } => {
    const d: unknown = e.data;
    const actor: Person | null = e.actor_id === null ? null : personOfId(e.actor_id);
    const mine = actor?.kind === 'me';
    const by = actor === null ? null : inline(actor);
    const join = (...parts: (string | null)[]): string | undefined => {
      const text = parts.filter((p): p is string => p !== null && p !== '').join(' · ');
      return text === '' ? undefined : text;
    };
    switch (e.type) {
      case 'opened':
        return { title: t('evOpened', { id: `INC-${String(number)}` }), detail: join(str(d, 'reason'), str(d, 'check'), by), tone: 'key' };
      case 'notified': {
        const who = str(d, 'recipient');
        return { title: who === null ? t('evNotified') : t('evNotifiedTo', { name: who }), detail: join(strList(d, 'channels').join(' · ')), tone: 'plain' };
      }
      case 'acked': {
        const src = str(d, 'source');
        const key = src === null ? null : sourceKey(src);
        const mtta = seconds(num(d, 'mtta_ms', 'mttaMs'));
        return {
          title: actor === null ? t('evAcked') : mine ? t('evAckedMe') : by === null ? t('evAckedMember') : t('evAckedBy', { name: by }),
          detail: join(key === null ? src : t(key), mtta === null ? null : t('mtta', { time: mtta }), t('evAckDetail')),
          tone: 'done',
        };
      }
      case 'escalated': {
        // the API writes `index`: the 0-based step of the plan that was notified (step 0 is the opening notification), so the level a person
        // counts is index + 1 (core/incidents/escalation.ts: data { index, trigger, restart? })
        const index = num(d, 'index');
        const level = index === null ? null : index + 1;
        return { title: level === null ? t('evEscalated') : t('evEscalatedLevel', { level }), detail: join(str(d, 'recipient'), by), tone: 'key' };
      }
      case 'note':
        return { title: mine ? t('evNoteMe') : by === null ? t('evNote') : t('evNoteBy', { name: by }), detail: noteText(d) || undefined, tone: 'plain' };
      case 'status_page':
        return { title: t('evStatusPage'), detail: join(stateText(str(d, 'state')), str(d, 'message'), by), tone: 'plain' };
      case 'resolved': {
        const reason = str(d, 'reason');
        const mttr = seconds(num(d, 'mttr_ms', 'mttrMs'));
        const why = reason === 'auto' ? t('evResolvedAuto') : reason === 'manual' ? t('evResolvedManual') : reason === 'orphaned' ? t('evResolvedOrphan') : reason === 'environment_archived' ? t('evResolvedEnvArchived') : null;
        return { title: t('evResolved'), detail: join(why, mttr === null ? null : t('mttr', { time: mttr }), by), tone: 'done' };
      }
      case 'grouped': {
        const service = str(d, 'serviceId', 'service_id');
        const name = service === null || serviceName === undefined ? null : serviceName(service);
        return { title: t('evGrouped'), detail: join(name, str(d, 'title')), tone: 'plain' };
      }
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
