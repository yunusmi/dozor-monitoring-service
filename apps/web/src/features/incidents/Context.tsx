import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { ArrowDown } from '@phosphor-icons/react/dist/ssr/ArrowDown';
import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { Database } from '@phosphor-icons/react/dist/ssr/Database';
import { Globe } from '@phosphor-icons/react/dist/ssr/Globe';
import { HardDrives } from '@phosphor-icons/react/dist/ssr/HardDrives';
import { Heartbeat } from '@phosphor-icons/react/dist/ssr/Heartbeat';
import { Lightning } from '@phosphor-icons/react/dist/ssr/Lightning';
import { Stack } from '@phosphor-icons/react/dist/ssr/Stack';
import { Tray } from '@phosphor-icons/react/dist/ssr/Tray';
import { useId, type ReactNode } from 'react';
import { useFormat } from '../../app/public';
import { messages as checkMessages } from '../checks/messages';
import { denialText } from '../checks/model';
import { buildChain, groupedServiceIds, lastFailure, stateTone, type ChainNode } from './chain';
import type { CheckKindValue, IncidentEventRecord, IncidentRecord, ResultPoint, ServiceGraphData } from './contract';
import { messages } from './messages';
import { cleanForDisplay } from './text';
import { DENIED, shownError, type Denied, type Loaded } from './useContextData';

type Key = Parameters<ReturnType<typeof messages.useT>>[0];

/** The same icons as the service list (by type); an unknown type gets the globe. */
function typeIcon(type: string | undefined): ReactNode {
  const p = { size: 16, 'aria-hidden': true } as const;
  switch (type) {
    case 'postgres': return <Database {...p} />;
    case 'redis': return <Lightning {...p} />;
    case 'rabbitmq': return <Tray {...p} />;
    case 'kafka': return <Stack {...p} />;
    case 'server': return <HardDrives {...p} />;
    case 'cron': return <Heartbeat {...p} />;
    case 'k8s': return <Cube {...p} />;
    default: return <Globe {...p} />;
  }
}

const STATE_KEY: Readonly<Record<string, Key>> = {
  ok: 'svcOk',
  warning: 'svcWarning',
  critical: 'svcCritical',
  no_data: 'svcNoData',
  maintenance: 'svcMaintenance',
};

/** A placeholder line of a card, with a retry when the data failed. */
function Placeholder({ text, busy = false, onRetry }: { text: string; busy?: boolean; onRetry?: (() => void) | undefined }) {
  const t = messages.useT();
  if (busy) return <p role="status" aria-busy="true" className="inc-quiet">{text}</p>;
  return (
    <div className="inc-placeholder">
      <p className="inc-quiet">{text}</p>
      {onRetry !== undefined && <Button variant="ghost" onClick={onRetry}>{t('retry')}</Button>}
    </div>
  );
}

function Node({ item, root, rootCause }: { item: ChainNode; root: boolean; rootCause: boolean }) {
  const t = messages.useT();
  const state = item.node?.state;
  const stateKey = state === undefined ? undefined : STATE_KEY[state];
  const marked = root && rootCause;
  const tone = marked ? 'root' : stateTone(state);
  const note = marked ? t('chainRootCause') : stateKey === undefined ? null : t(stateKey);
  return (
    <div className={`inc-node inc-node-${tone}`}>
      {typeIcon(item.node?.type)}
      <span className="inc-node-name">{item.node === null ? t('chainUnknownService') : cleanForDisplay(item.node.name, 120)}</span>
      {note !== null && <span className="inc-node-note">{note}</span>}
    </div>
  );
}

export interface ChainCardProps {
  readonly incident: Pick<IncidentRecord, 'root_service_id'>;
  readonly events: readonly IncidentEventRecord[];
  /** DENIED: not for this member (a limited member is not asked; a 403 is final): a placeholder without a retry. */
  readonly graph: Loaded<ServiceGraphData | Denied>;
}

/** A2 "Цепочка зависимостей" (source.ts, item 13): dependents on top, the root cause at the bottom, an arrow reads "depends on". */
export function ChainCard({ incident, events, graph }: ChainCardProps) {
  const t = messages.useT();
  const labelId = useId();
  const rootId = incident.root_service_id;
  let body: ReactNode;
  if (rootId === null) body = <Placeholder text={t('chainNoService')} />;
  else if (graph.data === DENIED) body = <Placeholder text={t('chainDenied')} />;
  else if (graph.data === undefined && graph.isError) body = <Placeholder text={t('chainFailed')} onRetry={() => { void graph.refetch(); }} />;
  else if (graph.data === undefined) body = <Placeholder text={t('chainLoading')} busy />;
  else {
    const grouped = groupedServiceIds(events, rootId);
    const chain = buildChain(rootId, graph.data, grouped);
    const last = chain.levels.length - 1;
    body = (
      <div className="inc-chain-wrap">
        <ol className="inc-chain" aria-label={t('chainOrder')}>
          {chain.levels.flatMap((level, i) => level.map((item, j) => (
            <li key={item.id} className="inc-chain-item">
              {i > 0 && j === 0 && <ArrowDown size={16} aria-hidden="true" className="inc-chain-arrow" />}
              <Node item={item} root={i === last} rootCause={chain.rootCause} />
            </li>
          )))}
        </ol>
        {chain.apart.length > 0 && (
          <>
            <p className="inc-quiet">{t('chainApart')}</p>
            <ul className="inc-chain" aria-label={t('chainApart')}>
              {chain.apart.map((item) => <li key={item.id} className="inc-chain-item"><Node item={item} root={false} rootCause={false} /></li>)}
            </ul>
          </>
        )}
        {chain.hidden > 0 && <p className="inc-quiet">{t('chainHidden', { count: chain.hidden })}</p>}
        {chain.rootCause && <p className="inc-quiet">{t('chainGrouped', { count: grouped.length })}</p>}
        {graph.isError && <p className="inc-quiet">{t('chainStale')}</p>}
      </div>
    );
  }
  return (
    <Card kicker={<span id={labelId}>{t('chainTitle')}</span>} aria-labelledby={labelId} className="inc-card">
      {body}
    </Card>
  );
}

export interface LastErrorCardProps {
  readonly incident: Pick<IncidentRecord, 'root_check_id'>;
  /** DENIED: the server refused (403): a placeholder without a retry. */
  readonly results: Loaded<readonly ResultPoint[] | Denied>;
  /**
   * The kind of the check (useRootCheckKind): a denial (`auth_failed`, `forbidden`) is put in words by it, the same as K1 (T-432, Q-59).
   * null: unknown, the error is shown as the raw text.
   */
  readonly kind: CheckKindValue | null;
}

/** A2 "Последняя ошибка" (source.ts, item 14): the newest failed result of the incident's check. */
export function LastErrorCard({ incident, results, kind }: LastErrorCardProps) {
  const t = messages.useT();
  const tc = checkMessages.useT();
  const f = useFormat();
  const labelId = useId();
  let body: ReactNode;
  if (incident.root_check_id === null) body = <Placeholder text={t('lastNoCheck')} />;
  else if (results.data === DENIED) body = <Placeholder text={t('lastDenied')} />;
  else if (results.data === undefined && results.isError) body = <Placeholder text={t('lastFailed')} onRetry={() => { void results.refetch(); }} />;
  else if (results.data === undefined) body = <Placeholder text={t('lastLoading')} busy />;
  else {
    const point = lastFailure(results.data);
    if (point === null) body = <Placeholder text={t('lastNone')} />;
    else {
      const error = shownError(point);
      // a denial in words, its params as data (as K1 shows them); without the kind, or anything else: the text as it came
      const denial = kind === null ? null : denialText(error, kind);
      const words = denial === null ? error : denial.detail === null ? tc(denial.key) : tc('failureWithDetail', { text: tc(denial.key), detail: denial.detail });
      const text = error !== '' ? words : point.status !== null ? t('lastHttp', { status: point.status }) : t('lastNoText');
      const location = cleanForDisplay(point.location, 64).trim();
      let when: string;
      try { when = f.dateTime(point.time); } catch { when = point.time; }
      const meta = [
        error !== '' && point.status !== null ? t('lastStatus', { status: point.status }) : null,
        // the client schema is open (no bounds): a latency that is not a real duration is not shown
        point.latency_ms === null || !Number.isFinite(point.latency_ms) || point.latency_ms < 0 ? null : t('lastLatency', { ms: f.number(point.latency_ms) }),
      ].filter((part): part is string => part !== null);
      body = (
        <div className="inc-error">
          <span className="inc-error-text">{text}</span>
          <span>
            {location !== '' && <>{t('lastWhere', { location })} · </>}
            <time dateTime={point.time}>{when}</time>
          </span>
          {meta.length > 0 && <span>{meta.join(' · ')}</span>}
        </div>
      );
    }
  }
  return (
    <Card kicker={<span id={labelId}>{t('lastTitle')}</span>} aria-labelledby={labelId} className="inc-card">
      {body}
      {results.data !== undefined && results.isError && <p className="inc-quiet">{t('lastStale')}</p>}
    </Card>
  );
}
