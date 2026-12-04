import { useFormat } from '../../app/public';
import { clean } from './markdown';
import { messages } from './messages';
import { eventKey } from './present';
import type { TimelineEntry } from './source';

/** The incident's events, oldest first, in the side column of N3. Text of a note or a message is shown as plain text. */
export function Timeline({ events, startedAt }: { events: readonly TimelineEntry[]; startedAt: string }) {
  const t = messages.useT();
  const format = useFormat();
  const day = (iso: string): string => format.date(iso, { day: 'numeric', month: 'short', year: 'numeric' });
  const startDay = day(startedAt);
  return (
    <section className="pm-timeline" aria-labelledby="pm-timeline-h">
      <h2 id="pm-timeline-h" className="pm-kicker">{t('timelineTitle')}</h2>
      {events.length === 0 ? (
        <p className="pm-quiet">{t('timelineEmpty')}</p>
      ) : (
        <ol className="pm-events">
          {events.map((e) => (
            <li key={e.id} className="pm-event">
              <time dateTime={e.at} className="pm-event-time">{format.time(e.at)}{day(e.at) !== startDay && <span className="pm-event-date">{format.date(e.at, { day: 'numeric', month: 'short' })}</span>}</time>
              <span className="pm-event-text">
                {t(eventKey(e.type))}
                {e.detail !== '' && <span className="pm-event-detail">{clean(e.detail).slice(0, 300)}</span>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
