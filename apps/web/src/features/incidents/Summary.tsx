import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { Tag } from '@dozor/ui/tag';
import { Broadcast } from '@phosphor-icons/react/dist/ssr/Broadcast';
import { Sparkle } from '@phosphor-icons/react/dist/ssr/Sparkle';
import { useId } from 'react';
import { useFormat } from '../../app/public';
import { messages } from './messages';
import { readSummary } from './present';

export interface SummaryCardProps {
  /** `ai_summary` as sent (source.ts, item 4). */
  readonly raw: unknown;
  /** The status page text of this summary; absent when the member may not publish. */
  readonly onStatusText?: ((text: string) => void) | undefined;
}

/** N2: what is happening, the probable cause, what to do, the sources. Everything is plain text (never markup); a document it cannot read is "no summary". */
export function SummaryCard({ raw, onStatusText }: SummaryCardProps) {
  const t = messages.useT();
  const f = useFormat();
  const labelId = useId();
  const summary = readSummary(raw);
  const updated = summary?.updatedAt ?? null;
  const statusText = summary === null ? '' : [summary.happening, summary.cause].filter((s): s is string => s !== null).join(' ');
  return (
    <Card
      kicker={<span id={labelId} className="inc-kicker"><Sparkle size={14} aria-hidden="true" />{t('sumTitle')}</span>}
      aria-labelledby={labelId}
      className="inc-card"
      meta={updated === null ? undefined : t('sumUpdated', { time: f.time(updated) })}
    >
      {summary === null ? (
        <p className="inc-quiet">{t('sumNone')}</p>
      ) : (
        <div className="inc-summary">
          {summary.happening !== null && <section><h3 className="inc-sub">{t('sumHappening')}</h3><p>{summary.happening}</p></section>}
          {summary.cause !== null && <section><h3 className="inc-sub">{t('sumCause')}</h3><p>{summary.cause}</p></section>}
          {summary.actions.length > 0 && (
            <section>
              <h3 className="inc-sub">{t('sumActions')}</h3>
              <ul className="inc-actions-list">{summary.actions.map((a, i) => <li key={`${String(i)}-${a}`}>{a}</li>)}</ul>
            </section>
          )}
          {summary.sources.length > 0 && (
            <section>
              <h3 className="inc-sub">{t('sumSources')}</h3>
              <ul className="inc-tags">{summary.sources.map((s, i) => <li key={`${String(i)}-${s}`}><Tag variant="neutral">{s}</Tag></li>)}</ul>
            </section>
          )}
          {onStatusText !== undefined && statusText !== '' && (
            <Button variant="secondary" icon={<Broadcast size={16} aria-hidden="true" />} onClick={() => { onStatusText(statusText); }}>{t('sumToStatusPage')}</Button>
          )}
        </div>
      )}
      <p className="inc-note">{t('sumNote')}</p>
    </Card>
  );
}
