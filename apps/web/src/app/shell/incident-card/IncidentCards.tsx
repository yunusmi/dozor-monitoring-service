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
import { canTake, cardArrivals, CLOSE_AFTER_MS, minutesDown, nextShown, serviceOf, type CardDetail } from './model';
import type { CardSource } from './source';
import './incident-card.css';

const INCIDENTS: ReadonlySet<string> = new Set(['incidents']);
const MEMBERS_STALE_MS = 5 * 60_000;
const NAMES_SHOWN = 3;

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
  const env = company?.environments.find((e) => e.id === incident.envId)?.key;
  const grouped = detail.data?.grouped ?? 0;
  const since = incident.startedAt === null ? null : env === undefined ? t('sinceNoEnv', { time: format.time(incident.startedAt) }) : t('since', { time: format.time(incident.startedAt), env });
  const body = grouped > 0 ? t('groupDown', { count: grouped }) : since;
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
  return <div className="app-incident-cards">{card}</div>;
}
