import { Button } from '@dozor/ui/button';
import { useEffect, useRef, useState } from 'react';
import { isAbort, isApiError, useActor, useApi, useSession } from '../../app/public';
import { typeIcon } from '../services/present';
import { isServiceKind, type DiscoveredEntry, type ServiceKind } from './contract';
import {
  addressOf,
  canAddDiscovered,
  canSeeDiscoveries,
  DISCOVERY_MAX_WAIT_MS,
  DISCOVERY_POLL_MS,
  DISCOVERY_SHOWN,
  discoveryEnvOf,
  itemKey,
  quickAddOf,
  type QuickAdd,
} from './discovery';
import { messages, type OnboardingT } from './messages';
import { keyMayRenew, outcomeOf } from './outcome';
import type { OnboardingSource } from './source';

type Look =
  | { readonly state: 'loading' }
  /** Connected, nothing reported yet: asked again every pollMs. */
  | { readonly state: 'notYet' }
  /** Still nothing after maxWaitMs: no more asking until "check again". */
  | { readonly state: 'silent' }
  | { readonly state: 'done'; readonly items: readonly DiscoveredEntry[] }
  | { readonly state: 'failed' }
  | { readonly state: 'forbidden' };

const isForbidden = (e: unknown): boolean => isApiError(e) && e.status === 403;

/**
 * The agent's last report. Asked once the agent is online; while the agent has reported nothing it is asked again every `pollMs` up
 * to `maxWaitMs`, never while the tab is hidden. A failure stops the asking and is said with a retry; 403 says who may see it.
 */
function useDiscoveries(source: OnboardingSource, agentId: string | null, pollMs: number, maxWaitMs: number) {
  const [look, setLook] = useState<Look>({ state: 'loading' });
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (agentId === null) return undefined;
    const controller = new AbortController();
    const deadline = Date.now() + maxWaitMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onVisible = (): void => {
      if (!document.hidden) {
        document.removeEventListener('visibilitychange', onVisible);
        void read();
      }
    };
    const read = async (): Promise<void> => {
      if (document.hidden) {
        document.addEventListener('visibilitychange', onVisible);
        return;
      }
      try {
        const found = await source.discovered(agentId, controller.signal);
        if (controller.signal.aborted) return;
        if (found.reportedAt !== null) {
          setLook({ state: 'done', items: found.items });
          return;
        }
        if (Date.now() >= deadline) {
          setLook({ state: 'silent' });
          return;
        }
        setLook({ state: 'notYet' });
        timer = setTimeout(() => { void read(); }, pollMs);
      } catch (e) {
        if (isAbort(e) || controller.signal.aborted) return;
        setLook({ state: isForbidden(e) ? 'forbidden' : 'failed' });
      }
    };
    setLook({ state: 'loading' });
    void read();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [source, agentId, pollMs, maxWaitMs, round]);
  return { look, again: () => { setRound((n) => n + 1); } };
}

type Failure = 'conflict' | 'forbidden' | 'failed' | 'maybe' | 'checkFailed' | 'checkMaybe' | 'checkForbidden';
type RowState = { readonly phase: 'adding' } | { readonly phase: 'added' } | { readonly phase: 'failed'; readonly why: Failure };

const KIND_LABEL: Readonly<Record<ServiceKind, Parameters<OnboardingT>[0]>> = {
  http: 'kindHttp',
  postgres: 'kindPostgres',
  redis: 'kindRedis',
  rabbitmq: 'kindRabbitmq',
  kafka: 'kindKafka',
  server: 'kindServer',
  cron: 'kindCron',
  k8s: 'kindK8s',
};

/** The name of a type; a kind this client does not know is shown as the server sent it. */
const kindLabel = (t: OnboardingT, kind: string): string => (isServiceKind(kind) ? t(KIND_LABEL[kind]) : kind);

const FAILURE_TEXT: Readonly<Record<Failure, Parameters<OnboardingT>[0]>> = {
  conflict: 'discoveredAddConflict',
  forbidden: 'discoveredAddForbidden',
  failed: 'discoveredAddFailed',
  maybe: 'discoveredAddMaybe',
  checkFailed: 'discoveredCheckNotSaved',
  checkMaybe: 'discoveredCheckMaybe',
  // the same words as O3: the service exists, only its check was refused
  checkForbidden: 'checkForbiddenRow',
};

/**
 * «добавить» of the found items: a service, then its check (discovery.ts). One Idempotency-Key per item and step: a retry after an
 * unknown outcome repeats the same request; a service saved before a failed check is kept, so a retry attaches the check to IT.
 */
function useQuickAdd(source: OnboardingSource) {
  const api = useApi();
  const [rows, setRows] = useState<ReadonlyMap<string, RowState>>(new Map());
  const services = useRef(new Map<string, string>());
  const keys = useRef(new Map<string, string>());
  const busy = useRef(new Set<string>());
  const keyFor = (scope: string): string => {
    let key = keys.current.get(scope);
    if (key === undefined) {
      key = api.newIdempotencyKey();
      keys.current.set(scope, key);
    }
    return key;
  };
  const setRow = (k: string, row: RowState): void => {
    setRows((cur) => new Map(cur).set(k, row));
  };

  const add = async (k: string, plan: QuickAdd): Promise<void> => {
    if (busy.current.has(k) || rows.get(k)?.phase === 'added') return;
    busy.current.add(k);
    setRow(k, { phase: 'adding' });
    let creating = false;
    try {
      let serviceId = services.current.get(k);
      if (serviceId === undefined) {
        creating = true;
        serviceId = (await source.createService(plan.service, keyFor(`service|${k}`))).id;
        creating = false;
        services.current.set(k, serviceId);
      }
      await source.createCheck(serviceId, plan.check, keyFor(`check|${k}|${serviceId}`));
      setRow(k, { phase: 'added' });
    } catch (e) {
      const outcome = outcomeOf(e);
      // a definite answer ends that attempt: the next press is a new action; an unknown one keeps the key so the retry is the same request
      if (keyMayRenew(e)) for (const scope of [...keys.current.keys()]) if (scope === `service|${k}` || scope.startsWith(`check|${k}|`)) keys.current.delete(scope);
      // a refusal of the check comes after the service was saved: it is said as such, never as "no right to add services"
      const why: Failure = creating ? outcome : outcome === 'forbidden' ? 'checkForbidden' : outcome === 'maybe' ? 'checkMaybe' : 'checkFailed';
      setRow(k, { phase: 'failed', why });
    } finally {
      busy.current.delete(k);
    }
  };
  return { rows, add };
}

interface Agent {
  readonly id: string;
  readonly envIds: readonly string[];
}

/** How often the card asks again while the agent has reported nothing, and for how long (defaults: discovery.ts). */
export interface DiscoveryTiming {
  readonly pollMs?: number;
  readonly maxWaitMs?: number;
}

/**
 * O4 "Найдено в сети агента" (`GET /agents/{id}/discoveries`): the found services of the agent, each with «добавить» (a service and a
 * tcp check through this agent, discovery.ts). `agent` is null until the agent is online; `offline` says the wait for it gave up.
 */
export function DiscoveredCard({
  source,
  agent,
  offline,
  pollMs = DISCOVERY_POLL_MS,
  maxWaitMs = DISCOVERY_MAX_WAIT_MS,
}: {
  source: OnboardingSource;
  agent: Agent | null;
  offline: boolean;
} & DiscoveryTiming) {
  const t = messages.useT();
  const actor = useActor();
  const { company } = useSession();
  const visible = canSeeDiscoveries(actor);
  const { look, again } = useDiscoveries(source, visible && agent !== null ? agent.id : null, pollMs, maxWaitMs);
  const { rows, add } = useQuickAdd(source);
  const [all, setAll] = useState(false);
  const envId = agent === null ? null : discoveryEnvOf(agent.envIds, company?.environments ?? []);
  const mayAdd = canAddDiscovered(actor, envId);

  let body;
  if (!visible) body = <p className="ob-note dz-text-muted">{t('discoveredForbidden')}</p>;
  else if (agent === null) body = <p className="ob-note dz-text-muted">{offline ? t('discoveredOffline') : t('discoveredWaiting')}</p>;
  else if (look.state === 'loading') body = <p className="ob-note dz-text-muted" role="status">{t('discoveredLoading')}</p>;
  else if (look.state === 'notYet') body = <p className="ob-note dz-text-muted" role="status">{t('discoveredNotYet')}</p>;
  else if (look.state === 'forbidden') body = <p className="ob-note dz-text-muted" role="status">{t('discoveredForbidden')}</p>;
  else if (look.state === 'silent' || look.state === 'failed') {
    const failed = look.state === 'failed';
    body = (
      <div className="ob-col ob-col-tight">
        <p className={failed ? 'ob-note ob-bad' : 'ob-note dz-text-muted'} role="status">{failed ? t('discoveredFailed') : t('discoveredSilent')}</p>
        <div><Button type="button" variant="secondary" onClick={again}>{failed ? t('discoveredRetry') : t('discoveredAgain')}</Button></div>
      </div>
    );
  } else if (look.items.length === 0) body = <p className="ob-note dz-text-muted" role="status">{t('discoveredEmpty')}</p>;
  else {
    const id = agent.id;
    const shown = (all ? look.items : look.items.slice(0, DISCOVERY_SHOWN)).map((item) => ({
      item,
      k: itemKey(item),
      label: t('discoveredItem', { kind: kindLabel(t, item.kind), address: addressOf(item) }),
      plan: mayAdd ? quickAddOf(item, id, envId) : null,
    }));
    body = (
      <>
        <ul className="ob-found" aria-label={t('discoveredKicker')}>
          {shown.map(({ item, k, label, plan }) => (
            <li key={k}>
              <span className="ob-found-icon">{typeIcon(item.kind, 16)}</span>
              <span className="ob-found-name">{label}</span>
              {mayAdd && <FoundAction t={t} label={label} row={rows.get(k)} onAdd={plan === null ? null : () => { void add(k, plan); }} />}
            </li>
          ))}
        </ul>
        {shown.length < look.items.length && (
          <div><Button type="button" variant="ghost" onClick={() => { setAll(true); }}>{t('discoveredMore', { count: look.items.length })}</Button></div>
        )}
        <p className="ob-note dz-text-muted">{mayAdd ? t('discoveredAddNote') : t('discoveredReadOnly')}</p>
        {mayAdd && shown.some((s) => s.plan === null) && <p className="ob-note dz-text-muted">{t('discoveredManualHint')}</p>}
      </>
    );
  }

  return (
    <div className="ob-card ob-card-found">
      <span className="ob-kicker">{t('discoveredKicker')}</span>
      <p className="ob-note dz-text-muted">{t('discoveredText')}</p>
      {body}
    </div>
  );
}

/** The right side of a found row: «добавить», its progress, its result. `onAdd` null: the item cannot be added here. */
function FoundAction({ t, label, row, onAdd }: { t: OnboardingT; label: string; row: RowState | undefined; onAdd: (() => void) | null }) {
  if (onAdd === null) return <span className="ob-found-end ob-note dz-text-muted">{t('discoveredManual')}</span>;
  if (row === undefined) {
    return <Button type="button" variant="ghost" className="ob-found-end ob-found-add" aria-label={t('discoveredAddLabel', { item: label })} onClick={onAdd}>{t('discoveredAdd')}</Button>;
  }
  if (row.phase === 'adding') return <span className="ob-found-end ob-note dz-text-muted" role="status">{t('discoveredAdding')}</span>;
  if (row.phase === 'added') return <span className="ob-found-end ob-note dz-text-muted" role="status">{t('discoveredAdded')}</span>;
  // a refusal (of the service or of its check) would be refused again: no retry
  const final = row.why === 'conflict' || row.why === 'forbidden' || row.why === 'checkForbidden';
  return (
    <span className="ob-found-end ob-found-failed">
      <span className="ob-note ob-bad" role="status">{t(FAILURE_TEXT[row.why])}</span>
      {!final && <Button type="button" variant="ghost" className="ob-found-add" aria-label={t('discoveredAddRetryLabel', { item: label })} onClick={onAdd}>{t('discoveredAddRetry')}</Button>}
    </span>
  );
}
