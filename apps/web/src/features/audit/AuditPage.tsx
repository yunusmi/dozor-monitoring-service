import { Avatar } from '@dozor/ui/avatar';
import { Banner } from '@dozor/ui/banner';
import { Button, ButtonLink } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Field } from '@dozor/ui/field';
import { Input } from '@dozor/ui/input';
import { Select } from '@dozor/ui/select';
import { Table, Td, Th } from '@dozor/ui/table';
import { ClockCounterClockwise } from '@phosphor-icons/react/dist/ssr/ClockCounterClockwise';
import { DownloadSimple } from '@phosphor-icons/react/dist/ssr/DownloadSimple';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useRef, useState, type FormEvent } from 'react';
import { hasRole, isAbort, isApiError, queryKey, useFormat, useSession } from '../../app/public';
import { messages, type AuditT } from './messages';
import { DEFAULT_FILTERS, OBJECT_MAX, PERIOD_DAYS, csvHref, type AuditFilters, type AuditItem, type AuditMember, type AuditSource, type PeriodDays } from './source';
import { useAuditSource } from './useAuditSource';
import './audit.css';

const retryOnce = (count: number, error: Error): boolean => !isAbort(error) && !isApiError(error) && count < 1;

/** audit.view: owner and admin, and only without an environment restriction. Everything else, an unknown role included, gets nothing. */
function useMayView(): boolean {
  const { company } = useSession();
  return company !== null && hasRole(company.role, 'admin') && company.unrestrictedScope;
}

const SOURCE_KEY = {
  web: 'sourceWeb',
  api: 'sourceApi',
  telegram: 'sourceTelegram',
  push: 'sourcePush',
  system: 'sourceSystem',
  ios: 'sourceIos',
  android: 'sourceAndroid',
} as const;

/** Names the sources of Q-62 and of the contract; anything else a newer server sends is shown as the text it is (shortened). */
export function sourceLabel(t: AuditT, source: string): string {
  if (Object.hasOwn(SOURCE_KEY, source)) return t(SOURCE_KEY[source as keyof typeof SOURCE_KEY]);
  return source === '' ? t('sourceUnknown') : source.slice(0, 32);
}

const VERB_KEY = {
  create: 'verbCreate',
  update: 'verbUpdate',
  delete: 'verbDelete',
  ack: 'verbAck',
  resolve: 'verbResolve',
  escalate: 'verbEscalate',
  invite: 'verbInvite',
  remove: 'verbRemove',
  revoke: 'verbRevoke',
  restore: 'verbRestore',
  copy: 'verbCopy',
  leave: 'verbLeave',
} as const;
const OBJECT_KEY = {
  service: 'objService',
  check: 'objCheck',
  incident: 'objIncident',
  alert_rule: 'objAlertrule',
  schedule: 'objSchedule',
  policy: 'objPolicy',
  member: 'objMember',
  invite: 'objInvite',
  api_token: 'objApitoken',
  secret: 'objSecret',
  environment: 'objEnvironment',
  status_page: 'objStatuspage',
  org: 'objOrg',
  channel: 'objChannel',
  agent: 'objAgent',
  // the re-encryption of a heartbeat token (worker jobs/rekey, T-436): never `check`
  heartbeat_token: 'objHeartbeattoken',
  // the memory of a dependency the agent suggested (api agents/traffic-deps.ts, object_id `<from>/<to>`)
  service_dep: 'objServicedep',
} as const;
/** Actions of the system jobs and the agent that are not `<object>.<verb>`: named as a whole. */
const ACTION_KEY = {
  'janitor.incident_close': 'actJanitorIncidentClose',
  'janitor.archived_env_purge': 'actJanitorArchivedEnvPurge',
  'system.rekey': 'actSystemRekey',
  'agents.trafficDep': 'actAgentsTrafficDep',
} as const;

const known = <K extends Record<string, string>>(map: K, code: string): code is Extract<keyof K, string> => Object.hasOwn(map, code);

/** `object_type` is a server code: the known ones are named, any other is shown as the raw code. */
export function objectLabel(t: AuditT, code: string): string {
  return known(OBJECT_KEY, code) ? t(OBJECT_KEY[code]) : code;
}

/** `action` is a server code like `service.update`: named when it is a known whole code or both its parts are known, otherwise the raw code. */
export function actionLabel(t: AuditT, code: string): string {
  if (known(ACTION_KEY, code)) return t(ACTION_KEY[code]);
  const dot = code.lastIndexOf('.');
  if (dot > 0) {
    const object = code.slice(0, dot);
    const verb = code.slice(dot + 1);
    if (known(OBJECT_KEY, object) && known(VERB_KEY, verb)) return t('actionOf', { verb: t(VERB_KEY[verb]), object: t(OBJECT_KEY[object]) });
  }
  return code;
}

const shortId = (id: string): string => id.slice(0, 8);

interface Who {
  readonly label: string;
  /** a name for the avatar; null for a pseudonym, a token and the system */
  readonly name: string | null;
}

/**
 * The actor of an entry. An id the member list does not hold is a FORMER member: the person may have left or been removed and still
 * have an account, so it is never called deleted. "Удалённый пользователь" is only for an entry whose actor the server has cut loose
 * (a user entry without an actor_id). Without the member list nobody is called former either: "участник #id".
 * No label is ever derived from the id of the entry itself.
 */
export function actorOf(t: AuditT, entry: AuditItem, members: ReadonlyMap<string, AuditMember> | null): Who {
  const id = entry.actor_id;
  switch (entry.actor_type) {
    case 'system': return { label: t('actorSystem'), name: null };
    case 'token': return { label: id === null ? t('actorTokenPlain') : t('actorToken', { id: shortId(id) }), name: null };
    case 'user': {
      if (id === null) return { label: t('actorDeleted'), name: null };
      const m = members?.get(id);
      if (m !== undefined) return { label: m.name ?? m.email, name: m.name ?? m.email };
      return { label: members === null ? t('actorMember', { id: shortId(id) }) : t('actorFormer', { id: shortId(id) }), name: null };
    }
    default: return { label: t('actorUnknown'), name: null };
  }
}

/** The diff is server data: shown as shortened text in a text node, never parsed or put into HTML. */
export function diffText(diff: unknown): string {
  if (diff === null || diff === undefined) return '';
  try {
    const text = typeof diff === 'string' ? diff : JSON.stringify(diff);
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
  } catch {
    return '';
  }
}

function Row({ entry, members }: { entry: AuditItem; members: ReadonlyMap<string, AuditMember> | null }) {
  const t = messages.useT();
  const format = useFormat();
  const who = actorOf(t, entry, members);
  let when: string;
  try { when = format.dateTime(entry.at); } catch { when = entry.at.slice(0, 32); }
  const type = objectLabel(t, entry.object_type);
  const object = entry.object_id === null ? type : t('objectOf', { type, id: entry.object_id });
  const diff = diffText(entry.diff);
  return (
    <tr>
      <Td className="audit-when dz-text-muted">{when}</Td>
      <Td>
        <span className="audit-who">
          {who.name === null ? <span className="audit-pseudo" aria-hidden="true">?</span> : <Avatar name={who.name} tone="neutral" decorative />}
          <span className="audit-who-text">{who.label}</span>
        </span>
      </Td>
      <Td>
        <span className="audit-what">{actionLabel(t, entry.action)}</span>
        <span className="audit-sub dz-text-muted">{object}</span>
        {diff !== '' && <span className="audit-diff dz-text-muted" title={diff}>{diff}</span>}
      </Td>
      <Td className="audit-source dz-text-muted">{sourceLabel(t, entry.source)}</Td>
    </tr>
  );
}

function periodKey(days: PeriodDays): 'period7' | 'period30' | 'period90' | 'period365' {
  return days === 7 ? 'period7' : days === 30 ? 'period30' : days === 90 ? 'period90' : 'period365';
}

function Filters({ applied, members, onApply }: { applied: AuditFilters; members: readonly AuditMember[]; onApply: (next: AuditFilters) => void }) {
  const t = messages.useT();
  const { company } = useSession();
  const [draft, setDraft] = useState(applied);
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    onApply({ ...draft, object: draft.object.trim().slice(0, OBJECT_MAX) });
  };
  return (
    <form className="audit-filters" role="search" aria-label={t('filters')} onSubmit={submit}>
      <Field label={t('filterActor')}>
        {(c) => (
          <Select {...c} value={draft.actor ?? ''} onChange={(e) => { setDraft({ ...draft, actor: e.target.value === '' ? null : e.target.value }); }}>
            <option value="">{t('allActors')}</option>
            {members.map((m) => <option key={m.user_id} value={m.user_id}>{m.name ?? m.email}</option>)}
          </Select>
        )}
      </Field>
      <Field label={t('filterObject')}>
        {(c) => <Input {...c} value={draft.object} maxLength={OBJECT_MAX} placeholder={t('objectPlaceholder')} onChange={(e) => { setDraft({ ...draft, object: e.target.value }); }} />}
      </Field>
      <Field label={t('filterEnv')}>
        {(c) => (
          <Select {...c} value={draft.env ?? ''} onChange={(e) => { setDraft({ ...draft, env: e.target.value === '' ? null : e.target.value }); }}>
            <option value="">{t('allEnvs')}</option>
            {(company?.environments ?? []).map((env) => <option key={env.id} value={env.id}>{env.name}</option>)}
          </Select>
        )}
      </Field>
      <Field label={t('filterPeriod')}>
        {(c) => (
          <Select {...c} value={String(draft.days)} onChange={(e) => { setDraft({ ...draft, days: PERIOD_DAYS.find((d) => String(d) === e.target.value) ?? 7 }); }}>
            {PERIOD_DAYS.map((d) => <option key={d} value={d}>{t(periodKey(d))}</option>)}
          </Select>
        )}
      </Field>
      <div className="audit-filter-actions">
        <Button type="submit" variant="secondary">{t('apply')}</Button>
        <Button type="button" variant="ghost" onClick={() => { setDraft(DEFAULT_FILTERS); onApply(DEFAULT_FILTERS); }}>{t('reset')}</Button>
      </div>
    </form>
  );
}

function Log({ source, filters, members }: { source: AuditSource; filters: AuditFilters; members: ReadonlyMap<string, AuditMember> | null }) {
  const t = messages.useT();
  const { company } = useSession();
  const scope = { orgId: company?.id ?? '', envId: null };
  const query = useInfiniteQuery({
    queryKey: queryKey(scope, 'audit', filters),
    queryFn: ({ signal, pageParam }) => source.list(filters, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next,
    retry: retryOnce,
  });
  if (query.isPending) return <p role="status" aria-busy="true" className="audit-status dz-text-muted">{t('loading')}</p>;
  if (query.isError && query.data === undefined) {
    return (
      <Banner
        tone="problem"
        announce="assertive"
        icon={<WarningCircle size={18} />}
        title={t('loadErrorTitle')}
        action={<Button variant="secondary" loading={query.isFetching} onClick={() => { void query.refetch(); }}>{t('retry')}</Button>}
      >
        {t('loadErrorText')}
      </Banner>
    );
  }
  const rows = query.data?.pages.flatMap((p) => p.items) ?? [];
  if (rows.length === 0) return <EmptyState icon={<ClockCounterClockwise size={30} />} title={t('emptyTitle')} description={t('emptyText')} />;
  return (
    <>
      <div className="audit-scroll" role="region" aria-label={t('caption')} tabIndex={0}>
        <Table className="audit-table" caption={t('caption')}>
          <thead>
            <tr><Th>{t('colWhen')}</Th><Th>{t('colWho')}</Th><Th>{t('colWhat')}</Th><Th>{t('colSource')}</Th></tr>
          </thead>
          <tbody>{rows.map((e) => <Row key={e.id} entry={e} members={members} />)}</tbody>
        </Table>
      </div>
      {query.isFetchNextPageError && <Banner tone="problem" announce="assertive" icon={<WarningCircle size={18} />} title={t('moreFailed')} />}
      {query.hasNextPage && (
        <Button className="audit-more" variant="secondary" loading={query.isFetchingNextPage} onClick={() => { void query.fetchNextPage(); }}>{t('more')}</Button>
      )}
    </>
  );
}

/** X3 audit log. `source` is the explicit parameter of the data (a test or the demo brings a fake, the app the HTTP source). */
export function AuditView({ source }: { source: AuditSource }) {
  const t = messages.useT();
  const { company } = useSession();
  const mayView = useMayView();
  const scope = { orgId: company?.id ?? '', envId: null };
  const [filters, setFilters] = useState<AuditFilters>(DEFAULT_FILTERS);
  // `now` for the CSV link is fixed when the filters are applied, so the link does not change under the user's cursor
  const stamp = useRef(Date.now());
  const members = useQuery({ queryKey: queryKey(scope, 'audit-members'), queryFn: ({ signal }) => source.listMembers(signal), enabled: mayView, retry: retryOnce });
  if (!mayView) return null;
  const map = members.data === undefined ? null : new Map(members.data.map((m) => [m.user_id, m]));
  return (
    <div className="audit-page">
      <header className="audit-head">
        <h1 className="audit-h1">{t('title')}</h1>
        <span className="audit-subtitle dz-text-muted">{t('subtitle')}</span>
        <ButtonLink className="audit-csv" variant="ghost" icon={<DownloadSimple size={16} aria-hidden="true" />} href={csvHref(company?.id ?? '', filters, stamp.current)} download aria-label={t('csvLabel')}>{t('csv')}</ButtonLink>
      </header>
      <p className="audit-retention dz-text-muted">{t('retention')}</p>
      <Filters
        applied={filters}
        members={members.data ?? []}
        onApply={(next) => { stamp.current = Date.now(); setFilters(next); }}
      />
      <Log source={source} filters={filters} members={map} />
    </div>
  );
}

export default function AuditPage() {
  const source = useAuditSource();
  return source === null ? null : <AuditView source={source} />;
}
