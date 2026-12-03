import { can } from '@dozor/core/config';
import { isSuppressedByMaintenance } from '@dozor/core/incidents';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Wrench } from '@phosphor-icons/react/dist/ssr/Wrench';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { queryKey, useApi, useFormat, useSession } from '../../app/public';
import { QueryState, retryOnce, useDemoOrHttp } from '../slo/shared';
import { MaintenanceDialog } from './MaintenanceDialog';
import { messages } from './messages';
import { createHttpMaintenanceSource, type MaintenanceSource, type WindowRow } from './source';
import './maintenance.css';

const DAY = 86_400_000;
/** The list shows what ended in the last 30 days (raw data is kept 30 days, Q-62) and everything ahead. */
const PAST_DAYS = 30;

/** Writes: engineer and up AND an unrestricted scope (rbac `maintenance.manage` reaches the whole company). Unknown role: no. */
export function canPlanMaintenance(role: string | undefined, unrestrictedScope: boolean | undefined): boolean {
  return role !== undefined && can({ role, envScope: unrestrictedScope === true ? null : [] }, 'maintenance.manage');
}

type Section = 'now' | 'next' | 'past';

export function sectionOf(w: WindowRow, nowMs: number): Section {
  if (w.endsAtMs <= nowMs) return 'past';
  return w.startsAtMs <= nowMs ? 'now' : 'next';
}

function WindowTable({ section, rows, names, nowMs }: { section: Section; rows: readonly WindowRow[]; names: ReadonlyMap<string, string>; nowMs: number }) {
  const t = messages.useT();
  const format = useFormat();
  const heading = section === 'now' ? t('sectionNow') : section === 'next' ? t('sectionNext') : t('sectionPast');
  const range = (w: WindowRow): string => {
    const sameDay = format.date(w.startsAtMs, { day: 'numeric', month: 'short', year: 'numeric' }) === format.date(w.endsAtMs, { day: 'numeric', month: 'short', year: 'numeric' });
    return sameDay
      ? `${format.date(w.startsAtMs, { day: 'numeric', month: 'short', year: 'numeric' })}, ${format.time(w.startsAtMs)} – ${format.time(w.endsAtMs)}`
      : `${format.dateTime(w.startsAtMs)} – ${format.dateTime(w.endsAtMs)}`;
  };
  return (
    <section className="mw-section" aria-labelledby={`mw-${section}`}>
      <h2 id={`mw-${section}`} className="mw-heading">{heading}</h2>
      <div className="dv-table-wrap">
        <Table caption={t('tableCaption', { section: heading })} className="mw-table">
          <thead>
            <tr><Th>{t('colTitle')}</Th><Th>{t('colWhen')}</Th><Th>{t('colServices')}</Th><Th>{t('colAlerts')}</Th></tr>
          </thead>
          <tbody>
            {rows.map((w) => {
              const known = w.serviceIds.map((id) => names.get(id) ?? t('serviceUnknown'));
              const shown = known.slice(0, 3);
              const muted = w.suppressAlerts && w.serviceIds.some((id) => isSuppressedByMaintenance([{ startsAt: w.startsAtMs, endsAt: w.endsAtMs, serviceIds: w.serviceIds, suppressAlerts: w.suppressAlerts }], id, nowMs));
              return (
                <tr key={w.id}>
                  <Td>
                    <span className="mw-title">{w.title}</span>
                    {w.message !== '' && <span className="mw-msg">{w.message}</span>}
                    {w.repeat !== null && <span className="mw-msg">{w.repeat === 'weekly' ? t('repeatWeekly') : t('repeatOther', { rule: w.repeat })}</span>}
                  </Td>
                  <Td className="dv-num mw-when-cell">{range(w)}</Td>
                  <Td>
                    <span className="mw-tags">
                      {shown.map((n, i) => <Tag key={`${String(i)}-${n}`} variant="neutral">{n}</Tag>)}
                      {known.length > shown.length && <span className="mw-msg">{t('servicesMore', { count: known.length - shown.length })}</span>}
                    </span>
                  </Td>
                  <Td>{muted ? <Tag variant="accent">{t('mutedNow')}</Tag> : <span className="mw-msg">{w.suppressAlerts ? t('alertsMuted') : t('alertsNotMuted')}</span>}</Td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      </div>
    </section>
  );
}

/** X4. `source` and `now` are explicit parameters (tests bring a fake and a clock). */
export function MaintenanceView({ source, now = Date.now }: { source: MaintenanceSource; now?: () => number }) {
  const t = messages.useT();
  const client = useQueryClient();
  const { company } = useSession();
  const mayPlan = canPlanMaintenance(company?.role, company?.unrestrictedScope);
  const orgId = company?.id ?? '';
  const key = queryKey({ orgId, envId: null }, 'maintenance', 'list');
  const [clock] = useState(() => now());
  const list = useQuery({ queryKey: key, queryFn: ({ signal }) => source.list(clock - PAST_DAYS * DAY, signal), retry: retryOnce });
  const servicesQuery = useQuery({ queryKey: queryKey({ orgId, envId: null }, 'maintenance', 'services'), queryFn: ({ signal }) => source.services(signal), retry: retryOnce });
  const names = useMemo(() => new Map((servicesQuery.data ?? []).map((s) => [s.id, s.name])), [servicesQuery.data]);
  const [dialog, setDialog] = useState(false);
  const [notice, setNotice] = useState('');

  const rows = useMemo(() => list.data ?? [], [list.data]);
  const groups = useMemo(() => {
    const by: Record<Section, WindowRow[]> = { now: [], next: [], past: [] };
    for (const w of rows) by[sectionOf(w, clock)].push(w);
    by.now.sort((a, b) => a.endsAtMs - b.endsAtMs);
    by.next.sort((a, b) => a.startsAtMs - b.startsAtMs);
    by.past.sort((a, b) => b.startsAtMs - a.startsAtMs);
    return by;
  }, [rows, clock]);

  const stale = (): void => { void client.invalidateQueries({ queryKey: key }); };
  const texts = { loading: t('loading'), errorTitle: t('errorTitle'), errorText: t('errorText'), retry: t('retry') };
  const state = QueryState({ query: list, texts });

  let body;
  if (state !== null) body = state;
  else if (rows.length === 0) {
    body = (
      <EmptyState
        icon={<Wrench size={30} />}
        titleLevel={2}
        title={t('emptyTitle')}
        description={mayPlan ? t('emptyText') : `${t('emptyText')} ${t('emptyViewer')}`}
        {...(mayPlan ? { action: <Button variant="secondary" onClick={() => { setDialog(true); }}>{t('emptyCta')}</Button> } : {})}
      />
    );
  } else {
    body = (['now', 'next', 'past'] as const).map((s) => (groups[s].length === 0 ? null : <WindowTable key={s} section={s} rows={groups[s]} names={names} nowMs={clock} />));
  }

  return (
    <div className="dv-page">
      <div className="dv-head">
        <h1 className="dv-title">{t('title')}</h1>
        {mayPlan && <Button variant="primary" className="dv-push" icon={<Plus size={16} aria-hidden="true" />} onClick={() => { setDialog(true); }}>{t('add')}</Button>}
      </div>
      <p className="dv-sub">{t('zoneNote', { zone: company?.timezone ?? 'UTC' })}</p>
      <p role="status" className="dz-sr-only mw-notice">{notice}</p>
      {body}
      {dialog && (
        <MaintenanceDialog
          source={source}
          now={() => now()}
          onStale={stale}
          onClose={() => { setDialog(false); }}
          onDone={(row) => { setDialog(false); setNotice(t('saved', { title: row.title })); stale(); }}
        />
      )}
    </div>
  );
}

export default function MaintenancePage() {
  const api = useApi();
  const loadDemo = import.meta.env.DEV && import.meta.env.MODE === 'demo' ? () => import('./fake').then((m) => m.createFakeMaintenanceSource(m.SAMPLE_WINDOWS)) : null;
  const source = useDemoOrHttp<MaintenanceSource>(() => createHttpMaintenanceSource(api), loadDemo, [api]);
  if (source === null) return null;
  return <MaintenanceView source={source} />;
}
