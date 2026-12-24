import { can } from '@dozor/core/config';
import { isSuppressedByMaintenance } from '@dozor/core/incidents';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Table, Td, Th } from '@dozor/ui/table';
import { Tag } from '@dozor/ui/tag';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Wrench } from '@phosphor-icons/react/dist/ssr/Wrench';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { queryKey, useApi, useI18n, useSession } from '../../app/public';
import { QueryState, retryOnce, useDemoOrHttp } from '../slo/shared';
import { MaintenanceDialog } from './MaintenanceDialog';
import { messages } from './messages';
import { hasPresetParams, readPreset, type MaintenancePreset } from './preset';
import { addLocalWeeks } from './time';
import { createHttpMaintenanceSource, REPEAT_WEEKLY, type MaintenanceSource, type WindowRow } from './source';
import './maintenance.css';

const DAY = 86_400_000;
/** The list shows what ended in the last 30 days (raw data is kept 30 days, Q-62) and everything ahead, and every weekly window however old. */
const PAST_DAYS = 30;

/** Writes: engineer and up AND an unrestricted scope (rbac `maintenance.manage` reaches the whole company). Unknown role: no. */
export function canPlanMaintenance(role: string | undefined, unrestrictedScope: boolean | undefined): boolean {
  return role !== undefined && can({ role, envScope: unrestrictedScope === true ? null : [] }, 'maintenance.manage');
}

type Section = 'now' | 'next' | 'past';

const WEEK = 7 * DAY;

/**
 * The occurrence of a window that matters at `nowMs`: the window itself, or for a weekly one the occurrence running now, else the next one.
 * Occurrences keep the local wall time of the zone of the company across a clock change (the server expands the real occurrences from the
 * same rule; this decides what the list shows and whether "muted now" is true).
 */
export function occurrenceAt(w: WindowRow, nowMs: number, timeZone = 'UTC'): WindowRow {
  if (w.repeat !== REPEAT_WEEKLY || w.endsAtMs - w.startsAtMs <= 0 || w.endsAtMs - w.startsAtMs >= WEEK) return w;
  // the UTC estimate is off by the size of a clock change at most, so one occurrence either side of it is looked at
  const guess = Math.max(0, Math.floor((nowMs - w.startsAtMs) / WEEK));
  for (let k = Math.max(0, guess - 1); k <= guess + 1; k++) {
    const endsAtMs = k === 0 ? w.endsAtMs : addLocalWeeks(w.endsAtMs, k, timeZone);
    if (endsAtMs > nowMs) return k === 0 ? w : { ...w, startsAtMs: addLocalWeeks(w.startsAtMs, k, timeZone), endsAtMs };
  }
  return w;
}

export function sectionOf(w: WindowRow, nowMs: number): Section {
  if (w.endsAtMs <= nowMs) return 'past';
  return w.startsAtMs <= nowMs ? 'now' : 'next';
}

function WindowTable({ section, rows, names, nowMs }: { section: Section; rows: readonly WindowRow[]; names: ReadonlyMap<string, string>; nowMs: number }) {
  const t = messages.useT();
  const { locale } = useI18n();
  const { company } = useSession();
  // the times of the list are in the time zone of the company, like the form and the note above the list (not the zone of the profile)
  const zone = company?.timezone ?? 'UTC';
  const formatIn = (ms: number, options: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat(locale, { timeZone: zone, ...options }).format(ms);
  const heading = section === 'now' ? t('sectionNow') : section === 'next' ? t('sectionNext') : t('sectionPast');
  const dayOpts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' };
  const timeOpts: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  const range = (w: WindowRow): string => {
    const sameDay = formatIn(w.startsAtMs, dayOpts) === formatIn(w.endsAtMs, dayOpts);
    return sameDay
      ? `${formatIn(w.startsAtMs, dayOpts)}, ${formatIn(w.startsAtMs, timeOpts)} – ${formatIn(w.endsAtMs, timeOpts)}`
      : `${formatIn(w.startsAtMs, { ...dayOpts, ...timeOpts })} – ${formatIn(w.endsAtMs, { ...dayOpts, ...timeOpts })}`;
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
            {rows.map((stored) => {
              const w = occurrenceAt(stored, nowMs, zone);
              const known = w.serviceIds.map((id) => names.get(id) ?? t('serviceUnknown'));
              const shown = known.slice(0, 3);
              const muted = w.suppressAlerts && w.serviceIds.some((id) => isSuppressedByMaintenance([{ startsAt: w.startsAtMs, endsAt: w.endsAtMs, serviceIds: w.serviceIds, suppressAlerts: w.suppressAlerts }], id, nowMs));
              return (
                <tr key={stored.id}>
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
  // A link with a preset (the ⌘K palette) opens the form, only for a member who may plan; anyone else sees the page as it is. It is taken
  // whenever the address gets one, also while this page is already open (the router keeps the page when only the search changes), and
  // the address is cleaned at once, so a reload or Back does not open the form again. The parsed search is untyped here (no route
  // declares it): read as unknown and checked by readPreset.
  const search: unknown = useRouterState({ select: (s): unknown => s.location.search });
  const navigate = useNavigate();
  const [preset, setPreset] = useState<{ readonly value: MaintenancePreset; readonly seq: number } | null>(null);
  const [dialog, setDialog] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!hasPresetParams(search)) return;
    const value = mayPlan ? readPreset(search) : null;
    if (value !== null) {
      // a new form for every preset: the dialog seeds its fields once (it is keyed on `seq`)
      setPreset((cur) => ({ value, seq: (cur?.seq ?? 0) + 1 }));
      setDialog(true);
    }
    void navigate({ to: '.', search: {}, replace: true });
  }, [search, mayPlan, navigate]);
  const closeDialog = (): void => { setDialog(false); setPreset(null); };

  const zone = company?.timezone ?? 'UTC';
  const rows = useMemo(() => list.data?.rows ?? [], [list.data]);
  const groups = useMemo(() => {
    const by: Record<Section, WindowRow[]> = { now: [], next: [], past: [] };
    for (const w of rows) by[sectionOf(occurrenceAt(w, clock, zone), clock)].push(w);
    by.now.sort((a, b) => occurrenceAt(a, clock, zone).endsAtMs - occurrenceAt(b, clock, zone).endsAtMs);
    by.next.sort((a, b) => occurrenceAt(a, clock, zone).startsAtMs - occurrenceAt(b, clock, zone).startsAtMs);
    by.past.sort((a, b) => b.startsAtMs - a.startsAtMs);
    return by;
  }, [rows, clock, zone]);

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
      {list.data?.truncated === true && <p role="status" className="dv-sub mw-truncated">{t('truncated')}</p>}
      {body}
      {dialog && (
        <MaintenanceDialog
          source={source}
          now={() => now()}
          onStale={stale}
          key={preset === null ? 'plain' : `preset-${String(preset.seq)}`}
          preset={preset?.value ?? null}
          onClose={closeDialog}
          // a form that is no longer shown (a new preset replaced it while it saved) must not close the one on screen
          onDone={(row, shown) => { if (shown) closeDialog(); setNotice(t('saved', { title: row.title })); stale(); }}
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
