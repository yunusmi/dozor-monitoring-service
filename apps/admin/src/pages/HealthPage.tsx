import { ArrowClockwise } from '@phosphor-icons/react/dist/ssr/ArrowClockwise';
import { HeartBreak } from '@phosphor-icons/react/dist/ssr/HeartBreak';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { EmptyState } from '@dozor/ui/empty-state';
import { StatusDot, type DotStatus } from '@dozor/ui/status-dot';
import { useHealth } from '../api/queries';
import type { ComponentHealth, HealthState } from '../api/types';
import { isMessageKey, type MessageKey } from '../i18n/messages';
import { useI18n } from '../i18n/I18n';
import { Loading, QueryError } from './QueryError';

const DOT: Readonly<Record<HealthState, DotStatus>> = { ok: 'healthy', degraded: 'degraded', down: 'problem', unknown: 'unknown' };

/** Probe names and codes come from a fixed list, but a new one must still show: the raw key is the fallback, never a blank. */
function useLabel(): (prefix: 'health.component.' | 'health.code.', key: string) => string {
  const { t } = useI18n();
  return (prefix, key) => {
    const full = `${prefix}${key}`;
    return isMessageKey(full) ? t(full) : key;
  };
}

function Part({ part }: { part: ComponentHealth }) {
  const { t } = useI18n();
  const label = useLabel();
  const stateText = t(`health.state.${part.state}` satisfies MessageKey);
  const name = label('health.component.', part.name);
  return (
    <li className="adm-li">
      <Card problem={part.state !== 'ok'}>
        <div className="adm-part-head">
          <StatusDot status={DOT[part.state]} label={stateText} pulse={part.state === 'down'} />
          <span>{name}</span>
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

  const header = (
    <div className="adm-head">
      <h1 className="adm-title">{t('health.title')}</h1>
      {query.dataUpdatedAt > 0 && <span className="adm-muted adm-small">{t('health.updated', { time: time(new Date(query.dataUpdatedAt)) })}</span>}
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

function Snapshot({ snapshot, stale }: { snapshot: NonNullable<ReturnType<typeof useHealth>['data']>; stale: boolean }) {
  const { t } = useI18n();
  if (snapshot.components.length === 0) {
    return <EmptyState icon={<HeartBreak size={28} />} title={t('health.empty.title')} description={t('health.empty.text')} />;
  }
  return (
    <>
      {snapshot.state === 'ok' ? (
        // A stale "ok" is never shown as a quiet "all working".
        stale ? null : <p className="adm-muted">{t('health.ok')}</p>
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
    </>
  );
}
