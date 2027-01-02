import { Button, ButtonLink, IconButton } from '@dozor/ui/button';
import { CheckCircle } from '@phosphor-icons/react/dist/ssr/CheckCircle';
import { UserCheck } from '@phosphor-icons/react/dist/ssr/UserCheck';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { X } from '@phosphor-icons/react/dist/ssr/X';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useActionKey } from '../../api/action-key';
import { isAbort, isApiError } from '../../api/errors';
import { matchesKey, queryKey } from '../../api/keys';
import { useFormat } from '../../i18n/context';
import { MAIN_ID } from '../../router/RouteEffects';
import { useSession } from '../../services';
import { useLayout } from '../layout';
import { useLinkClick } from '../nav';
import { watchKey, type WatchedIncident } from '../watch';
import { cardMessages } from './messages';
import { canTake, cardArrivals, CLOSE_AFTER_MS, isStatusFailure, minutesDown, nextShown, serviceOf, type CardDetail } from './model';
import type { CardSource } from './source';
import './incident-card.css';

const INCIDENTS: ReadonlySet<string> = new Set(['incidents']);
const MEMBERS_STALE_MS = 5 * 60_000;
const NAMES_SHOWN = 3;
/** A card waits this long at most for its second line (the last error), so that it appears whole and is announced once. */
const SETTLE_MS = 2000;

const retryOnce = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

type Tone = 'problem' | 'calm';
/** The icon of the mockup: a failure, a person (yours, taken), working again. */
type Mark = 'down' | 'person' | 'up';

/**
 * The card of WB1: top right, over any page. `role` alert for a failure, status for the rest (MESSAGES.md); focus is never moved
 * into it. Closed by its button or Escape (focus inside); when it held the focus, the focus goes to the page, never to nowhere.
 * A calm card closes by itself after CLOSE_AFTER_MS, but not while the pointer or the focus is on it.
 */
function Card({ tone, mark, title, body, actions, onClose, autoClose }: {
  tone: Tone;
  mark: Mark;
  title: string;
  body?: ReactNode;
  actions?: ReactNode;
  onClose: () => void;
  autoClose: boolean;
}) {
  const t = cardMessages.useT();
  const ref = useRef<HTMLDivElement>(null);
  const [hold, setHold] = useState(false);
  const close = (): void => {
    const hadFocus = ref.current?.contains(document.activeElement) === true;
    onClose();
    if (hadFocus) document.getElementById(MAIN_ID)?.focus();
  };
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!autoClose || hold) return undefined;
    const timer = setTimeout(() => { latest.current(); }, CLOSE_AFTER_MS);
    return () => { clearTimeout(timer); };
  }, [autoClose, hold]);
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); }
  };
  const icon = mark === 'down' ? <WarningCircle size={26} /> : mark === 'person' ? <UserCheck size={26} /> : <CheckCircle size={26} />;
  return (
    <div
      ref={ref}
      className={`app-incident-card app-incident-card-${tone}`}
      onKeyDown={onKeyDown}
      onMouseEnter={() => { setHold(true); }}
      onMouseLeave={() => { setHold(false); }}
      onFocus={() => { setHold(true); }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setHold(false); }}
    >
      <span className="app-incident-card-icon" aria-hidden="true">{icon}</span>
      <div className="app-incident-card-main">
        {/* only the words are announced, not the buttons */}
        <div role={tone === 'problem' ? 'alert' : 'status'} aria-atomic="true" className="app-incident-card-text">
          <p className="app-incident-card-title">{title}</p>
          {body !== undefined && <p className="app-incident-card-body">{body}</p>}
        </div>
        {actions !== undefined && <div className="app-incident-card-actions">{actions}</div>}
      </div>
      <IconButton variant="ghost" className="app-incident-card-close" label={t('close')} icon={<X size={17} aria-hidden="true" />} onClick={close} />
    </div>
  );
}

function useIncidentLink(id: string | null, onDone: () => void): { href: string; onClick: ReturnType<ReturnType<typeof useLinkClick>> } {
  const click = useLinkClick(onDone);
  const href = id === null ? '/incidents' : `/incidents/${encodeURIComponent(id)}`;
  return { href, onClick: click(href) };
}

/**
 * The second line of a failure (WB1): what the check got ("Приходит 503 вместо 200", or the stored error text as the incident page shows
 * it) and, only when the engine grouped this incident into another one, "Похоже, из-за <that service>". `ready` once the reads are
 * done (or failed), at most SETTLE_MS after the card came: a card is shown whole, not rewritten while a screen reader reads it.
 */
function useProblemWords(source: CardSource, orgId: string, incident: WatchedIncident, detail: CardDetail | undefined, down: boolean, detailLoading: boolean) {
  const t = cardMessages.useT();
  const scope = { orgId, envId: null };
  const checkId = detail?.rootCheckId ?? null;
  const envId = detail?.envId ?? incident.envId;
  const from = detail?.startedAt ?? incident.startedAt;
  const failure = useQuery({
    queryKey: queryKey(scope, 'incidents', 'card-error', incident.id),
    queryFn: ({ signal }) => source.lastFailure(checkId ?? '', envId ?? '', from, signal),
    enabled: down && checkId !== null && envId !== null,
    retry: retryOnce,
  });
  const statusRule = failure.data !== undefined && failure.data !== null && isStatusFailure(failure.data);
  const expected = useQuery({
    // what a check expects is its setting, not live data: read once
    queryKey: queryKey(scope, 'card-check', checkId),
    queryFn: ({ signal }) => source.expectedStatus(checkId ?? '', signal),
    enabled: statusRule && checkId !== null,
    staleTime: Number.POSITIVE_INFINITY,
    retry: retryOnce,
  });
  const causeId = detail?.groupedInto ?? null;
  const causeDetail = useQuery({
    queryKey: queryKey(scope, 'incidents', 'card', causeId),
    queryFn: ({ signal }) => source.detail(causeId ?? '', signal),
    enabled: causeId !== null,
    retry: retryOnce,
  });
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => { setLate(true); }, SETTLE_MS);
    return () => { clearTimeout(timer); };
  }, []);
  const ready = late || !(detailLoading || failure.isLoading || expected.isLoading || causeDetail.isLoading);

  const f = failure.data ?? null;
  let problem: string | null = null;
  if (f !== null) {
    if (isStatusFailure(f)) problem = expected.data === undefined || expected.data === null ? `HTTP ${String(f.status)}` : t('returns', { code: f.status, expected: expected.data });
    else if (f.error !== '') problem = f.error;
    else if (f.status !== null) problem = `HTTP ${String(f.status)}`;
  }
  const c = causeDetail.data;
  const cause = c === undefined ? null : serviceOf(c) ?? (c.title.trim() === '' ? null : c.title.trim());
  return { ready, problem, cause };
}

/** One incident: down with "Беру" and "Открыть", then yours, taken by somebody else, or working again. */
function SingleCard({ incident, open, source, orgId, onClose }: {
  incident: WatchedIncident;
  open: boolean;
  source: CardSource;
  orgId: string;
  onClose: () => void;
}) {
  const t = cardMessages.useT();
  const format = useFormat();
  const client = useQueryClient();
  const { snapshot, company } = useSession();
  const narrow = useLayout() === 'narrow';
  const size = narrow ? 'touch' : 'md';
  const detailKey = queryKey({ orgId, envId: null }, 'incidents', 'card', incident.id);
  const detail = useQuery({ queryKey: detailKey, queryFn: ({ signal }) => source.detail(incident.id, signal), retry: retryOnce });
  const status = detail.data?.status ?? 'triggered';
  const ackedBy = detail.data?.ackedBy ?? null;
  const other = status === 'acknowledged' && ackedBy !== snapshot.user.id;
  const members = useQuery({
    queryKey: queryKey({ orgId, envId: null }, 'members', 'card-names'),
    queryFn: ({ signal }) => source.members(signal),
    enabled: other && ackedBy !== null,
    staleTime: MEMBERS_STALE_MS,
    retry: retryOnce,
  });
  const words = useProblemWords(source, orgId, incident, detail.data, status === 'triggered', detail.isLoading);
  const key = useActionKey();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const link = useIncidentLink(incident.id, onClose);

  // The open list says it is not open any more, the incident read earlier says it is: read it again (who took it, or resolved).
  const refetch = detail.refetch;
  const stale = !open && detail.data?.status === 'triggered';
  useEffect(() => {
    if (stale) void refetch({ cancelRefetch: false });
  }, [stale, refetch]);
  // Gone or out of reach (404): nothing to tell about.
  const gone = isApiError(detail.error) && detail.error.status === 404;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (gone) closeRef.current();
  }, [gone]);

  const take = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const answer = await source.ack(incident.id, key.key());
      key.settle();
      client.setQueryData<CardDetail>(detailKey, (old) => ({ ...answer, grouped: answer.grouped ?? old?.grouped }));
      // every incident screen of the company reads again (the list, the badge, an open incident page)
      void client.invalidateQueries({ predicate: (q) => matchesKey(q.queryKey, orgId, null, INCIDENTS) && q.queryKey[5] !== incident.id });
    } catch (error) {
      key.settle(error);
      if (isApiError(error) && error.status === 409) {
        // somebody was faster: read it again, the card then says who
        void client.invalidateQueries({ queryKey: detailKey });
      } else if (isApiError(error) && error.status === 404) {
        onClose();
      } else if (alive.current) {
        setFailed(true);
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const service = serviceOf(incident);
  const name = service ?? incident.title;
  if (status === 'resolved') {
    const minutes = minutesDown(detail.data?.startedAt ?? incident.startedAt, detail.data?.resolvedAt ?? null);
    return <Card tone="calm" mark="up" autoClose onClose={onClose} title={t('up', { service: name })} {...(minutes === null ? {} : { body: t('upFor', { count: minutes }) })} />;
  }
  if (status === 'acknowledged' && !other) {
    return (
      <Card tone="calm" mark="person" autoClose onClose={onClose} title={t('mine')} body={t('mineText')}
        actions={<ButtonLink variant="secondary" size={size} href={link.href} onClick={link.onClick}>{t('open')}</ButtonLink>} />
    );
  }
  if (status === 'acknowledged') {
    const who = ackedBy === null ? undefined : members.data?.get(ackedBy);
    return <Card tone="calm" mark="person" autoClose onClose={onClose} title={t('takenBy', { name: who ?? t('someone') })} />;
  }
  if (!words.ready) return null;
  const env = company?.environments.find((e) => e.id === incident.envId)?.key;
  const grouped = detail.data?.grouped ?? 0;
  // the fallback when the last error cannot be read: since when, where
  const since = incident.startedAt === null ? null : env === undefined ? t('sinceNoEnv', { time: format.time(incident.startedAt) }) : t('since', { time: format.time(incident.startedAt), env });
  const main = grouped > 0 ? t('groupDown', { count: grouped }) : words.problem ?? since;
  const cause = words.cause === null ? null : t('cause', { service: words.cause });
  const body = [main?.replace(/[.\s]+$/, ''), cause].filter((part): part is string => part !== undefined && part !== null && part !== '').join('. ');
  return (
    <Card
      tone="problem"
      mark="down"
      autoClose={false}
      onClose={onClose}
      title={service === null ? incident.title : t('down', { service })}
      body={<>{body}{failed && <span className="app-incident-card-error">{t('takeFailed')}</span>}</>}
      actions={<>
        {canTake(company, incident.envId) && <Button variant="primary" size={size} loading={busy} onClick={() => { void take(); }}>{t('take')}</Button>}
        <ButtonLink variant="secondary" size={size} href={link.href} onClick={link.onClick}>{t('open')}</ButtonLink>
      </>}
    />
  );
}

function ManyCard({ items, onClose }: { items: readonly WatchedIncident[]; onClose: () => void }) {
  const t = cardMessages.useT();
  const narrow = useLayout() === 'narrow';
  const link = useIncidentLink(null, onClose);
  const names = items.slice(0, NAMES_SHOWN).map((i) => serviceOf(i) ?? i.title);
  return (
    <Card
      tone="problem"
      mark="down"
      autoClose={false}
      onClose={onClose}
      title={t('many', { count: items.length })}
      body={`${names.join(', ')}${items.length > NAMES_SHOWN ? ', …' : ''}`}
      actions={<ButtonLink variant="secondary" size={narrow ? 'touch' : 'md'} href={link.href} onClick={link.onClick}>{t('openList')}</ButtonLink>}
    />
  );
}

/**
 * T-559 (DZ-43): a NEW critical incident becomes a card on any page of the panel. Reads the shared watch query of the shell (watch.ts),
 * which the live connection invalidates; no poll of its own. What was open before the card started (the page load, another company)
 * is the baseline and never a card; only an answer read after the start counts as the baseline. At most one card.
 */
export function IncidentCards({ source }: { source: CardSource }) {
  const t = cardMessages.useT();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const [startedAt] = useState(() => Date.now());
  const watch = useQuery({
    queryKey: watchKey(orgId),
    queryFn: ({ signal }) => source.watch(signal),
    enabled: orgId !== '',
    // the baseline must be what is open NOW, not a cached answer of earlier
    refetchOnMount: 'always',
    retry: retryOnce,
  });
  const data = watch.status === 'success' && watch.dataUpdatedAt >= startedAt ? watch.data : undefined;
  const seen = useRef<Set<string> | null>(null);
  const [shown, setShown] = useState<readonly WatchedIncident[]>([]);
  useEffect(() => {
    if (data === undefined) return;
    const arrivals = cardArrivals(seen.current, data);
    seen.current = arrivals.seen;
    setShown((prev) => nextShown(prev, arrivals.fresh, data));
  }, [data]);

  const close = (): void => { setShown([]); };
  const first = shown[0];
  let card: ReactNode = null;
  if (shown.length > 1) card = <ManyCard items={shown} onClose={close} />;
  else if (first !== undefined) card = <SingleCard key={first.id} incident={first} open={watch.data?.some((i) => i.id === first.id) ?? true} source={source} orgId={orgId} onClose={close} />;
  // a labelled region while there is a card: keyboard and screen-reader users can jump to it (the failure inside stays role=alert)
  return <div className="app-incident-cards" {...(card === null ? {} : { role: 'region', 'aria-label': t('region') })}>{card}</div>;
}
