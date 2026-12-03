import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Card } from '@dozor/ui/card';
import { Checkbox } from '@dozor/ui/checkbox';
import { EmptyState } from '@dozor/ui/empty-state';
import { Input } from '@dozor/ui/input';
import { Tag } from '@dozor/ui/tag';
import { Toggle } from '@dozor/ui/toggle';
import { backoffMs, DIGEST_SECTIONS, NOTIFY_EVENTS, SPEC_OUTBOX_POLICY, validateDigestSettings } from '@dozor/core/notify';
import { BellRinging } from '@phosphor-icons/react/dist/ssr/BellRinging';
import { PaperPlaneTilt } from '@phosphor-icons/react/dist/ssr/PaperPlaneTilt';
import { WarningCircle } from '@phosphor-icons/react/dist/ssr/WarningCircle';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { isAbort, queryKey, useSession } from '../../app/public';
import { clockTimeIsValid, timeZoneIsValid, type DigestRecord } from './contract';
import { messages } from './messages';
import { LeaveDialog, Loading, LoadError, PageHead, SaveBar, SaveFailure, useLeaveGuard } from './parts';
import { readSaveProblem, useRights, type SaveProblem } from './problems';
import type { AlertingSource, ChannelView, RouteEntry } from './source';
import { useAlertingSource } from './useSource';

type T = ReturnType<typeof messages.useT>;
type DirtyReport = (id: string, dirty: boolean) => void;

const pairKey = (event: string, channelId: string): string => `${event}|${channelId}`;

function useScope() {
  const { company } = useSession();
  return useMemo(() => ({ orgId: company?.id ?? '', envId: null }), [company?.id]);
}

// ---- channels ----

function ChannelsCard({ source, canTest, channels }: { source: AlertingSource; canTest: boolean; channels: readonly ChannelView[] }) {
  const t = messages.useT();
  const [result, setResult] = useState('');
  const test = useMutation({
    mutationFn: (c: ChannelView) => source.testChannel(c.id).then((r) => ({ r, c })),
    onSuccess: ({ r, c }) => { setResult(r.ok ? t('testOk', { name: c.name }) : t('testFailed', { name: c.name })); },
    onError: (e, c) => {
      const p = readSaveProblem(e);
      setResult(p.kind === 'forbidden' ? t('testForbidden', { name: c.name }) : p.kind === 'other' ? t('testRejected', { name: c.name }) : t('testUnknown', { name: c.name }));
    },
  });
  return (
    <Card kicker={t('kChannels')} className="al-card">
      {channels.length === 0 ? (
        <EmptyState icon={<BellRinging size={30} />} title={t('noChannelsTitle')} description={t('noChannelsText')} />
      ) : (
        <ul className="al-list" aria-label={t('kChannels')}>
          {channels.map((c) => (
            <li key={c.id} className="al-list-row">
              <span className="al-row-text"><span className="al-row-name">{c.name}</span><span className="al-row-hint al-mono">{t(`type_${knownType(c.type)}`)}{c.detail === '' ? '' : ` · ${c.detail}`}</span></span>
              <Tag variant="neutral">{c.enabled ? t('chOn') : t('chOff')}</Tag>
              {canTest && (
                <Button variant="ghost" icon={<PaperPlaneTilt size={16} />} disabled={!c.enabled} loading={test.isPending && test.variables?.id === c.id} aria-label={t('testLabel', { name: c.name })} onClick={() => { setResult(''); test.mutate(c); }}>{t('test')}</Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div role="status" className="al-notice">{result}</div>
    </Card>
  );
}

function knownType(type: string): 'telegram' | 'email' | 'webhook' | 'push' | 'unknown' {
  return type === 'telegram' || type === 'email' || type === 'webhook' || type === 'push' ? type : 'unknown';
}

// ---- routes ----

function RoutesCard({ source, rights, channels, report }: { source: AlertingSource; rights: boolean; channels: readonly ChannelView[]; report: DirtyReport }) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useScope();
  const key = queryKey(scope, 'routes');
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => source.getRoutes(signal), retry: (n, e) => !isAbort(e) && n < 1 });
  const [edit, setEdit] = useState<ReadonlySet<string> | null>(null);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  const [notice, setNotice] = useState('');
  const known = useMemo(() => new Set(channels.map((c) => c.id)), [channels]);
  const baseline = useMemo(() => new Set((query.data ?? []).map((r) => pairKey(r.event, r.channelId))), [query.data]);
  const current = edit ?? baseline;
  const dirty = edit !== null && (edit.size !== baseline.size || [...edit].some((k) => !baseline.has(k)));
  const reported = useCallback((d: boolean) => { report('routes', d); }, [report]);
  useReportDirty(dirty, reported);

  const save = useMutation({
    mutationFn: (): Promise<readonly RouteEntry[]> => {
      // rows this screen cannot show (a channel it does not list, an event of a newer server) are not ours to drop
      const kept = (query.data ?? []).filter((r) => !known.has(r.channelId) || !(NOTIFY_EVENTS as readonly string[]).includes(r.event));
      const mine: RouteEntry[] = [];
      for (const event of NOTIFY_EVENTS) for (const c of channels) if (current.has(pairKey(event, c.id))) mine.push({ event, channelId: c.id });
      return source.putRoutes([...mine, ...kept]);
    },
    onSuccess: (next) => { client.setQueryData(key, next); setEdit(null); setProblem(null); setNotice(t('saved')); },
    onError: async (error) => {
      const next = readSaveProblem(error);
      setProblem(next);
      if (next.kind === 'unknown') await client.invalidateQueries({ queryKey: key });
    },
  });

  if (query.isPending) return <Card kicker={t('kRouting')} className="al-card"><Loading /></Card>;
  if (query.isError) return <Card kicker={t('kRouting')} className="al-card"><LoadError onRetry={() => { void query.refetch(); }} /></Card>;

  const toggle = (event: string, channelId: string, on: boolean): void => {
    const next = new Set(current);
    if (on) next.add(pairKey(event, channelId)); else next.delete(pairKey(event, channelId));
    setEdit(next);
    setProblem(null);
    setNotice('');
  };
  const enabled = channels.filter((c) => c.enabled);
  // the quiet exception that matters: a critical alert that goes nowhere
  const criticalLost = channels.length > 0 && !enabled.some((c) => current.has(pairKey('critical', c.id)));
  const disabled = !rights || save.isPending;

  return (
    <Card kicker={t('kRouting')} className="al-card">
      {channels.length === 0 ? (
        <p className="al-quiet">{t('noChannelsText')}</p>
      ) : (
        <div className="al-scroll">
          <table className="al-matrix">
            <caption className="al-sr">{t('routingCaption')}</caption>
            <thead>
              <tr>
                <th scope="col"><span className="al-sr">{t('colEvent')}</span></th>
                {channels.map((c) => <th scope="col" key={c.id}>{c.name}{!c.enabled && <span className="al-quiet"> ({t('chOff')})</span>}</th>)}
              </tr>
            </thead>
            <tbody>
              {NOTIFY_EVENTS.map((event) => (
                <tr key={event}>
                  <th scope="row">{t(`ev_${event}`)}</th>
                  {channels.map((c) => (
                    <td key={c.id}>
                      <Checkbox
                        label={<span className="al-sr">{t('routeLabel', { event: t(`ev_${event}`), channel: c.name })}</span>}
                        checked={current.has(pairKey(event, c.id))}
                        disabled={disabled}
                        onChange={(e) => { toggle(event, c.id, e.target.checked); }}
                      />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {criticalLost && (
        <Banner tone="problem" title={t('criticalLostTitle')}>{t('criticalLostText')}</Banner>
      )}
      <p className="al-quiet">{t('onCallNote')}</p>
      {problem !== null && <SaveFailure problem={problem} />}
      <div role="status" className="al-notice">{notice}</div>
      {rights && channels.length > 0 && (
        <SaveBar dirty={dirty} blockedReason={null} saving={save.isPending} reasonId={`${scope.orgId}-routes`} onDiscard={() => { setEdit(null); setProblem(null); }} onSave={() => { save.mutate(); }} />
      )}
    </Card>
  );
}

/** Report a changed dirty flag upward (an effect, because the parent holds the flags of several cards). */
function useReportDirty(dirty: boolean, report: (d: boolean) => void): void {
  useEffect(() => { report(dirty); return () => { report(false); }; }, [dirty, report]);
}

// ---- delivery (read-only, from core) ----

function DeliveryCard() {
  const t = messages.useT();
  const steps = Array.from({ length: SPEC_OUTBOX_POLICY.maxAttempts - 1 }, (_, i) => backoffMs(i + 1, SPEC_OUTBOX_POLICY.baseDelayMs) / 1000);
  return (
    <Card kicker={t('kDelivery')} className="al-card">
      <div className="al-tags" aria-label={t('backoffLabel')}>{steps.map((s) => <Tag key={s} variant="outline">{t('seconds', { count: s })}</Tag>)}</div>
      <dl className="al-facts">
        <div><dt>{t('maxAttempts')}</dt><dd>{SPEC_OUTBOX_POLICY.maxAttempts}</dd></div>
        <div><dt>{t('expiry')}</dt><dd>{t('minutes', { count: SPEC_OUTBOX_POLICY.expiryMs / 60_000 })}</dd></div>
      </dl>
      <p className="al-quiet">{t('deliveryNote')}</p>
    </Card>
  );
}

// ---- digest ----

interface DigestDraft {
  enabled: boolean;
  time: string;
  timezone: string;
  sections: readonly string[];
}

const toDraft = (d: DigestRecord): DigestDraft => ({ enabled: d.enabled, time: d.time, timezone: d.timezone, sections: d.sections });
const sameDigest = (a: DigestDraft, b: DigestDraft): boolean =>
  a.enabled === b.enabled && a.time.trim() === b.time.trim() && a.timezone.trim() === b.timezone.trim() && a.sections.length === b.sections.length && a.sections.every((s) => b.sections.includes(s));

export function digestProblems(d: DigestDraft): { time: boolean; timezone: boolean } {
  const core = validateDigestSettings(d.time.trim(), d.timezone.trim());
  return {
    time: core.includes('digest.invalid_time') || !clockTimeIsValid(d.time.trim()),
    timezone: core.includes('digest.invalid_time_zone') || !timeZoneIsValid(d.timezone.trim()),
  };
}

function DigestCard({ source, rights, report }: { source: AlertingSource; rights: boolean; report: DirtyReport }) {
  const t = messages.useT();
  const client = useQueryClient();
  const scope = useScope();
  const key = queryKey(scope, 'digest');
  const query = useQuery({ queryKey: key, queryFn: ({ signal }) => source.getDigest(signal), retry: (n, e) => !isAbort(e) && n < 1 });
  const [edit, setEdit] = useState<DigestDraft | null>(null);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  const [notice, setNotice] = useState('');
  const baseline = useMemo(() => (query.data === undefined ? null : toDraft(query.data)), [query.data]);
  const draft = edit ?? baseline;
  const dirty = edit !== null && baseline !== null && !sameDigest(edit, baseline);
  const reported = useCallback((d: boolean) => { report('digest', d); }, [report]);
  useReportDirty(dirty, reported);
  const timeId = useId();
  const zoneId = useId();

  const save = useMutation({
    mutationFn: (d: DigestDraft) => source.putDigest({ enabled: d.enabled, time: d.time.trim(), timezone: d.timezone.trim(), sections: d.sections }),
    onSuccess: (next) => { client.setQueryData(key, next); setEdit(null); setProblem(null); setNotice(t('saved')); },
    onError: async (error) => {
      const next = readSaveProblem(error);
      setProblem(next);
      if (next.kind === 'unknown') await client.invalidateQueries({ queryKey: key });
    },
  });

  if (query.isPending) return <Card kicker={t('kDigest')} className="al-card"><Loading /></Card>;
  if (query.isError || draft === null || baseline === null) return <Card kicker={t('kDigest')} className="al-card"><LoadError onRetry={() => { void query.refetch(); }} /></Card>;

  const bad = digestProblems(draft);
  const set = (patch: Partial<DigestDraft>): void => { setEdit({ ...draft, ...patch }); setProblem(null); setNotice(''); };
  const disabled = !rights || save.isPending;
  const unknown = draft.sections.filter((s) => !(DIGEST_SECTIONS as readonly string[]).includes(s));
  const reason = bad.time || bad.timezone ? t('blockedDigest') : null;

  return (
    <Card kicker={t('kDigest')} className="al-card">
      <Toggle checked={draft.enabled} disabled={disabled} label={t('digestEnabled')} onChange={(v) => { set({ enabled: v }); }} />
      <div className="al-two al-fields">
        <div className="al-field">
          <label htmlFor={timeId}>{t('digestTime')}</label>
          <Input id={timeId} value={draft.time} disabled={disabled} invalid={bad.time} inputMode="numeric" autoComplete="off" aria-describedby={bad.time ? `${timeId}-e` : undefined} onChange={(e) => { set({ time: e.target.value }); }} />
          {bad.time && <span id={`${timeId}-e`} className="al-err"><WarningCircle size={14} aria-hidden="true" />{t('errTime')}</span>}
        </div>
        <div className="al-field">
          <label htmlFor={zoneId}>{t('digestZone')}</label>
          <Input id={zoneId} value={draft.timezone} disabled={disabled} invalid={bad.timezone} autoComplete="off" spellCheck={false} aria-describedby={bad.timezone ? `${zoneId}-e` : undefined} onChange={(e) => { set({ timezone: e.target.value }); }} />
          {bad.timezone && <span id={`${zoneId}-e`} className="al-err"><WarningCircle size={14} aria-hidden="true" />{t('errZone')}</span>}
        </div>
      </div>
      <fieldset className="al-group" disabled={disabled}>
        <legend>{t('digestSections')}</legend>
        {DIGEST_SECTIONS.map((s) => (
          <Checkbox key={s} label={t(`sec_${s}`)} checked={draft.sections.includes(s)} onChange={(e) => { set({ sections: e.target.checked ? [...draft.sections, s] : draft.sections.filter((x) => x !== s) }); }} />
        ))}
      </fieldset>
      {unknown.length > 0 && <p className="al-quiet">{t('unknownSections', { count: unknown.length })}</p>}
      {problem !== null && <SaveFailure problem={problem} />}
      <div role="status" className="al-notice">{notice}</div>
      {rights && <SaveBar dirty={dirty} blockedReason={reason} saving={save.isPending} reasonId={`${zoneId}-reason`} onDiscard={() => { setEdit(null); setProblem(null); }} onSave={() => { save.mutate(draft); }} />}
    </Card>
  );
}

// ---- page ----

export function NotificationsView({ source }: { source: AlertingSource }) {
  const t: T = messages.useT();
  const rights = useRights('admin');
  const scope = useScope();
  const [dirtyMap, setDirtyMap] = useState<Readonly<Record<string, boolean>>>({});
  const report = useCallback<DirtyReport>((id, d) => { setDirtyMap((m) => (m[id] === d ? m : { ...m, [id]: d })); }, []);
  const dirty = Object.values(dirtyMap).some(Boolean);
  const blocker = useLeaveGuard(dirty);
  const channels = useQuery({ queryKey: queryKey(scope, 'channels'), queryFn: ({ signal }) => source.listChannels(signal), retry: (n, e) => !isAbort(e) && n < 1 });
  const list = channels.data ?? [];
  return (
    <div className="al-page">
      <PageHead title={t('notifTitle')} lead={t('notifLead')} />
      {!rights.canEdit && <p className="al-quiet">{t('readOnlyNote')}</p>}
      {channels.isPending ? <Loading /> : channels.isError ? <LoadError onRetry={() => { void channels.refetch(); }} /> : (
        <>
          <ChannelsCard source={source} canTest={rights.canEdit} channels={list} />
          <RoutesCard source={source} rights={rights.canEdit} channels={list} report={report} />
        </>
      )}
      <div className="al-two">
        <DeliveryCard />
        <DigestCard source={source} rights={rights.canEdit} report={report} />
      </div>
      <LeaveDialog blocker={blocker} />
    </div>
  );
}

export default function NotificationsPage() {
  const source = useAlertingSource();
  return source === null ? null : <NotificationsView source={source} />;
}
