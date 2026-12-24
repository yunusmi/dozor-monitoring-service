import { ArrowClockwise } from '@phosphor-icons/react/dist/ssr/ArrowClockwise';
import { HeartBreak } from '@phosphor-icons/react/dist/ssr/HeartBreak';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { EmptyState } from '@dozor/ui/empty-state';
import { StatusDot, type DotStatus } from '@dozor/ui/status-dot';
import { useHealth } from '../api/queries';
import type { ComponentHealth, HealthSnapshot, HealthState } from '../api/types';
import { isMessageKey, type MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18n';
import { useLabel } from './labels';
import { Loading, QueryError } from './QueryError';

const DOT: Readonly<Record<HealthState, DotStatus>> = { ok: 'healthy', degraded: 'degraded', down: 'problem', unknown: 'unknown' };
const QUEUE = 'queue_';

/** A part name: its own string, else "Очередь: <kind>" for an outbox queue, else the raw key (never a blank). */
function usePartName(): (name: string) => string {
  const { t } = useI18n();
  const label = useLabel();
  return (name) => {
    if (!isMessageKey(`health.component.${name}`) && name.startsWith(QUEUE) && name.length > QUEUE.length) {
      return t('health.component.queue', { name: name.slice(QUEUE.length) });
    }
    return label('health.component.', name);
  };
}

function Part({ part }: { part: ComponentHealth }) {
  const { t } = useI18n();
  const label = useLabel();
  const partName = usePartName();
  const stateText = t(`health.state.${part.state}` satisfies MessageKey);
  return (
    <li className="adm-li">
      <Card problem={part.state !== 'ok'}>
        <div className="adm-part-head">
          <StatusDot status={DOT[part.state]} label={stateText} pulse={part.state === 'down'} />
          <span>{partName(part.name)}</span>
        </div>
        <span className={`adm-part-state adm-part-${part.state}`}>{stateText}</span>
        {part.code !== null && <span className="adm-muted adm-small">{label('health.code.', part.code)}</span>}
      </Card>
    </li>
  );
}

export function HealthPage() {
  const { t, time } = useI18n();
  const query = useHealth();
  const checkedAt = query.data?.checkedAt ?? (query.dataUpdatedAt > 0 ? new Date(query.dataUpdatedAt) : null);

  const header = (
    <div className="adm-head">
      <h1 className="adm-title">{t('health.title')}</h1>
      {checkedAt !== null && <span className="adm-muted adm-small">{t('health.updated', { time: time(checkedAt) })}</span>}
      <Button className="adm-push" icon={<ArrowClockwise size={16} />} loading={query.isFetching} onClick={() => void query.refetch()}>
        {t('common.refresh')}
      </Button>
    </div>
  );

  if (query.isPending) {
    return (
      <>
        {header}
        <Loading />
      </>
    );
  }
  // Data from an earlier answer stays on screen while a refresh fails, with the error above it.
  const data = query.data;
  return (
    <>
      {header}
      {query.isError && <QueryError error={query.error} onRetry={() => void query.refetch()} />}
      {data !== undefined && query.isError && <Banner icon={<WarningCircle size={18} />} title={t('health.stale.title')}>{t('health.stale.text')}</Banner>}
      {data !== undefined && (
        <div className={query.isError ? 'adm-stale' : undefined} data-stale={query.isError ? 'true' : undefined}>
          <Snapshot snapshot={data} stale={query.isError} />
        </div>
      )}
    </>
  );
}

function Snapshot({ snapshot, stale }: { snapshot: HealthSnapshot; stale: boolean }) {
  const { t } = useI18n();
  const partName = usePartName();
  if (snapshot.components.length === 0) {
    return <EmptyState icon={<HeartBreak size={28} />} title={t('health.empty.title')} description={t('health.empty.text')} />;
  }
  const unmonitored = snapshot.unmonitored;
  return (
    <>
      {snapshot.state === 'ok' ? (
        // A stale "ok" is never shown as a quiet "all working"; with unseen parts it says "of what the API sees".
        stale ? null : <p className="adm-muted">{t(unmonitored.length > 0 ? 'health.okSeen' : 'health.ok')}</p>
      ) : snapshot.state === 'unknown' ? (
        <Banner icon={<WarningCircle size={18} />} title={t('health.banner.unknown')}>
          {t('health.banner.unknownText')}
        </Banner>
      ) : (
        <Banner tone="problem" icon={<WarningCircle size={18} />} title={t(snapshot.state === 'down' ? 'health.banner.down' : 'health.banner.degraded')} />
      )}
      <ul className="adm-grid">
        {snapshot.components.map((part) => (
          <Part key={part.name} part={part} />
        ))}
      </ul>
      {unmonitored.length > 0 && (
        <section aria-labelledby="adm-unmonitored" className="adm-section">
          <h2 id="adm-unmonitored" className="adm-subtitle">
            {t('health.unmonitored.title')}
          </h2>
          <p className="adm-muted adm-small">{t('health.unmonitored.text')}</p>
          <ul className="adm-inline-list">
            {unmonitored.map((name) => (
              <li key={name}>{partName(name)}</li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
