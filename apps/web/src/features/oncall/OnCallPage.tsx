import { can } from '@dozor/core/config';
import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Select } from '@dozor/ui/select';
import { Segmented } from '@dozor/ui/segmented';
import { Tag } from '@dozor/ui/tag';
import { CaretLeft } from '@phosphor-icons/react/dist/ssr/CaretLeft';
import { CaretRight } from '@phosphor-icons/react/dist/ssr/CaretRight';
import { Moon } from '@phosphor-icons/react/dist/ssr/Moon';
import { Airplane } from '@phosphor-icons/react/dist/ssr/Airplane';
import { Bell } from '@phosphor-icons/react/dist/ssr/Bell';
import { UserSwitch } from '@phosphor-icons/react/dist/ssr/UserSwitch';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState } from 'react';
import { ErrorScreen, ListEmpty, isAbort, isApiError, queryKey, useApi, useFormat, useI18n, useSession } from '../../app/public';
import { OverrideDialog, failureKey, mayHaveBeenApplied } from './OverrideDialog';
import { Rotation } from './Rotation';
import { messages, type MessageKey } from './messages';
import { DAYS_SHOWN, blockAt, computeRows, shiftSpan, dayHours, initials, makeGrid, orderProblem, positionOf, problemsOf, toCoreSchedule, weekStart, gridFrom, gridTo, type Block, type Grid } from './model';
import { clockShort, criticalWindow, formatDay, formatDayHead, formatInstant, weekdayName } from './present';
import { createHttpOnCallSource, type LayerRow, type OnCallSource, type ScheduleRow } from './source';
import './oncall.css';

/** BUSINESS_LOGIC 1: schedules are edited by engineers and above; a member limited to some environments edits no company-level setting (Q-39, Q-51). */
export function canEditSchedules(role: string | undefined, unrestrictedScope: boolean | undefined): boolean {
  // the rule lives in core (`schedules.manage`): an unknown or missing role gets nothing, a limited scope gets nothing company-level
  return can({ role: role ?? '', envScope: unrestrictedScope === true ? null : [] }, 'schedules.manage');
}

const NOBODY_KEYS: Readonly<Record<string, MessageKey>> = { same_as_primary: 'nobodyReserve', all_on_vacation: 'nobodyAll_on_vacation' };

type ZoneMode = 'schedule' | 'mine';

/** The clock of the screen: re-read once a minute (never a live region that speaks every tick). */
function useNow(now: () => number): number {
  const [value, setValue] = useState(now);
  useEffect(() => {
    const id = setInterval(() => { setValue(now()); }, 60_000);
    return () => { clearInterval(id); };
  }, [now]);
  return value;
}

const retryable = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

export interface OnCallViewProps {
  readonly source: OnCallSource;
  /** Injected clock (tests); the real one by default. */
  readonly now?: () => number;
}

/** The screen R1. `source` is the explicit parameter of the API (tests and demo bring a fake). */
export function OnCallView({ source, now = Date.now }: OnCallViewProps) {
  const t = messages.useT();
  const { locale } = useI18n();
  const format = useFormat();
  const client = useQueryClient();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const canEdit = canEditSchedules(company?.role, company?.unrestrictedScope);
  const scope = { orgId, envId: null } as const;
  const clock = useNow(now);
  const switcherId = useId();

  const schedules = useQuery({ queryKey: queryKey(scope, 'oncall', 'schedules'), queryFn: ({ signal }) => source.list(signal), retry: retryable });
  const people = useQuery({ queryKey: queryKey(scope, 'oncall', 'people'), queryFn: ({ signal }) => source.people(signal), retry: retryable });

  const [chosen, setChosen] = useState<string | null>(null);
  const [zoneMode, setZoneMode] = useState<ZoneMode>('schedule');
  const [page, setPage] = useState(0);
  const [dialog, setDialog] = useState<{ startsAt: number; endsAt: number } | 'blank' | null>(null);
  const [notice, setNotice] = useState('');
  const [reorderFailure, setReorderFailure] = useState<MessageKey | null>(null);
  const [reorderBusy, setReorderBusy] = useState<LayerRow['kind'] | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<LayerRow['kind'], readonly string[]>>>({});

  const list = schedules.data ?? [];
  const row: ScheduleRow | undefined = list.find((s) => s.id === chosen) ?? list[0];
  const viewerZone = format.timeZone;
  const zone = zoneMode === 'mine' ? viewerZone : (row?.timezone ?? viewerZone);

  const grid = useMemo<Grid | null>(() => {
    if (row === undefined) return null;
    try {
      return makeGrid(zone, weekStart(clock, zone) + page * DAYS_SHOWN);
    } catch {
      return null;
    }
    // the grid follows the day, not every tick of the clock
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [row, zone, page, Math.floor(clock / 3_600_000)]);

  const rowId = row?.id ?? '';
  const winFrom = grid === null ? 0 : gridFrom(grid) - 86_400_000;
  const winTo = grid === null ? 0 : gridTo(grid) + 86_400_000;
  const windowKey = queryKey(scope, 'oncall', 'window', rowId, String(winFrom), String(winTo));
  const win = useQuery({ queryKey: windowKey, queryFn: ({ signal }) => source.window(rowId, winFrom, winTo, signal), enabled: row !== undefined && grid !== null, retry: retryable });

  const refresh = (): void => { void client.invalidateQueries({ queryKey: queryKey(scope, 'oncall') }); };
  const peopleList = people.data ?? [];
  const nameOf = (id: string | null): string => (id === null ? '' : (peopleList.find((p) => p.id === id)?.name ?? t('unknownPerson')));

  const core = useMemo(() => (row === undefined || win.data === undefined ? null : toCoreSchedule(row, win.data.overrides, win.data.vacations)), [row, win.data]);
  const invalid = core !== null && problemsOf(core).length > 0;
  const rows = useMemo(() => {
    if (core === null || grid === null || invalid) return null;
    try {
      return computeRows(core, grid, win.data?.server);
    } catch {
      return null;
    }
  }, [core, grid, invalid, win.data?.server]);

  const reorder = async (kind: LayerRow['kind'], members: readonly string[]): Promise<boolean> => {
    if (row === undefined) return false;
    setReorderBusy(kind);
    setReorderFailure(null);
    try {
      await source.reorderMembers(row.id, kind, members);
      setNotice(t('orderSaved'));
      setDrafts((d) => ({ ...d, [kind]: undefined }));
      refresh();
      return true;
    } catch (error) {
      if (!isAbort(error)) {
        if (mayHaveBeenApplied(error)) refresh();
        setReorderFailure(failureKey(error));
      }
    } finally {
      setReorderBusy(null);
    }
    return false;
  };

  if (schedules.isError) return isApiError(schedules.error, 'forbidden') ? <ErrorScreen kind="forbidden" /> : <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void schedules.refetch(); }} />;
  if (schedules.isPending || people.isPending) return <p role="status" className="oncall-quiet oncall-pad">{t('loading')}</p>;
  if (people.isError) return <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void people.refetch(); }} />;

  const header = (
    <div className="oncall-head">
      <h1 className="oncall-title">{t('title')}</h1>
      <span className="oncall-tab">{t('tabSchedules')}</span>
      {canEdit && row !== undefined && (
        <Button variant="ghost" className="oncall-add" icon={<UserSwitch size={16} aria-hidden="true" />} onClick={() => { setDialog('blank'); }}>{t('override')}</Button>
      )}
    </div>
  );

  if (row === undefined) {
    return (
      <div className="oncall-page">
        {header}
        <ListEmpty kind="schedules" note={t('emptyHint')} />
      </div>
    );
  }

  const primary = row.layers.find((l) => l.kind === 'primary');
  const reserve = row.layers.find((l) => l.kind === 'secondary');
  const dayText = weekdayName(locale, row.handoffDow);
  const timeText = clockShort(row.handoffTime);
  const peopleIds = new Set(peopleList.map((p) => p.id));
  const label = (b: Block): string => {
    const span = { from: formatInstant(locale, zone, b.start), to: formatInstant(locale, zone, b.end) };
    const name = b.userId === null ? t(NOBODY_KEYS[b.nobody ?? ''] ?? 'nobodyInvalid') : nameOf(b.userId);
    return viewerZone !== zone
      ? t('blockInZone', { name, ...span, mineFrom: formatInstant(locale, viewerZone, b.start), mineTo: formatInstant(locale, viewerZone, b.end) })
      : t('blockLabel', { name, ...span });
  };
  const nowInGrid = grid !== null && clock >= gridFrom(grid) && clock < gridTo(grid);
  const onCallNow = rows === null ? undefined : blockAt(rows.final, clock);

  const layers: { id: string; name: string; sub: string; blocks: readonly Block[] | null; pick?: boolean }[] = rows === null ? [] : [
    { id: 'primary', name: t('layerPrimary'), sub: t('layerPrimarySub', { days: primary?.rotationDays ?? 0 }), blocks: rows.primary },
    ...(rows.reserve === null ? [] : [{ id: 'reserve', name: t('layerReserve'), sub: t('layerReserveSub', { days: reserve?.offsetDays ?? 0 }), blocks: rows.reserve }]),
    { id: 'overrides', name: t('layerOverrides'), sub: t('layerOverridesSub'), blocks: rows.overrides },
    { id: 'final', name: t('layerFinal'), sub: t('layerFinalSub'), blocks: rows.final, pick: true },
  ];

  const layerName = (kind: LayerRow['kind']): string => (kind === 'primary' ? t('layerPrimary') : t('layerReserve'));
  const rotationOf = (layer: LayerRow) => (
    <Rotation
      key={layer.kind}
      heading={reserve === undefined ? t('rotation') : t('rotationLayer', { layer: layerName(layer.kind) })}
      members={layer.members}
      nameOf={nameOf}
      hint={canEdit ? t('rotationHint', { days: layer.rotationDays, day: dayText, time: timeText }) : t('rotationHintReadOnly', { days: layer.rotationDays, day: dayText, time: timeText })}
      canEdit={canEdit}
      busy={reorderBusy !== null}
      problem={(() => {
        const draft = drafts[layer.kind];
        if (draft === undefined) return null;
        const p = orderProblem(row, win.data?.overrides ?? [], win.data?.vacations ?? [], layer.kind, draft, clock);
        return p === null ? null : t(p === 'samePerson' ? 'orderSamePerson' : 'orderInvalid');
      })()}
      onDraft={(members) => { setDrafts((d) => ({ ...d, [layer.kind]: members ?? undefined })); }}
      onSave={(members) => reorder(layer.kind, members)}
    />
  );

  let board;
  if (win.isError) board = <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void win.refetch(); }} />;
  else if (grid === null) board = <Banner tone="problem" title={t('invalidTitle')}>{t('invalidText')}</Banner>;
  else if (win.isPending) board = <p role="status" className="oncall-quiet oncall-pad">{t('loading')}</p>;
  else if (invalid) board = <Banner tone="problem" title={t('invalidTitle')}>{t('invalidText')}</Banner>;
  else if (rows === null) board = <ErrorScreen kind="server" headingLevel={2} onRetry={() => { void win.refetch(); }} />;
  else {
    const days = Array.from({ length: DAYS_SHOWN }, (_, i) => grid.firstDay + i);
    board = (
      <div className="oncall-scroll">
        <div className="oncall-board" style={nowInGrid ? ({ '--now': String(positionOf(grid, clock) / DAYS_SHOWN) } as React.CSSProperties) : undefined}>
          <div className="oncall-row oncall-days">
            <span />
            <div className="oncall-day-cells" aria-hidden="true">
              {days.map((d, i) => {
                const hours = dayHours(grid, i);
                const today = clock >= (grid.bounds[i] ?? 0) && clock < (grid.bounds[i + 1] ?? 0);
                return (
                  <span key={d} className={`oncall-day${today ? ' is-today' : ''}`} title={hours === 24 ? undefined : t('dstDay', { hours })}>
                    {formatDayHead(locale, d)}{hours === 24 ? '' : <sup>{hours}</sup>}
                  </span>
                );
              })}
            </div>
          </div>
          {layers.map((layer) => (
            <div className="oncall-row" key={layer.id}>
              <span className="oncall-layer"><span className="oncall-layer-name">{layer.name}</span><span className="oncall-quiet">{layer.sub}</span></span>
              <div className="oncall-track" role="list" aria-label={layer.name}>
                {(layer.blocks ?? []).map((b) => {
                  const name = b.userId === null ? t(NOBODY_KEYS[b.nobody ?? ''] ?? 'nobodyInvalid') : nameOf(b.userId);
                  const current = b.start <= clock && clock < b.end;
                  const cls = `oncall-block${current ? ' is-now' : ''}${b.userId === null ? ' is-nobody' : ''}`;
                  const style = { left: `${String(b.left)}%`, width: `max(calc(${String(b.width)}% - 3px), 6px)` };
                  const body = (
                    <>
                      <span className="oncall-avatar" aria-hidden="true">{b.userId === null ? '–' : initials(name)}</span>
                      <span className="oncall-block-name">{name}</span>
                    </>
                  );
                  return layer.pick === true && canEdit && b.userId !== null && b.end > clock ? (
                    <div role="listitem" key={b.key} className="oncall-cell" style={style}>
                      <button type="button" className={cls} aria-label={t('pickBlock', { name, from: formatInstant(locale, zone, b.start), to: formatInstant(locale, zone, b.end) })} onClick={() => { const whole = core === null ? b : shiftSpan(core, b);
                        setDialog({ startsAt: Math.max(whole.start, clock), endsAt: whole.end }); }}>{body}</button>
                    </div>
                  ) : (
                    <div role="listitem" key={b.key} className={cls} style={style} aria-label={label(b)} title={label(b)}>{body}</div>
                  );
                })}
              </div>
            </div>
          ))}
          {nowInGrid && <div className="oncall-now" aria-hidden="true" title={t('nowLine')} />}
        </div>
      </div>
    );
  }

  const firstDay = grid?.firstDay ?? 0;
  const rangeText = grid === null ? '' : t('range', { from: formatDay(locale, firstDay), to: formatDay(locale, firstDay + DAYS_SHOWN - 1) });
  return (
    <div className="oncall-page">
      {header}
      <p role="status" className="dz-sr-only">{notice}</p>
      <div className="oncall-bar">
        {list.length > 1 ? (
          <span className="oncall-pick">
            <label htmlFor={switcherId} className="dz-sr-only">{t('scheduleLabel')}</label>
            <Select id={switcherId} value={row.id} onChange={(e) => { setChosen(e.target.value); setPage(0); setDrafts({}); }}>
              {list.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </span>
        ) : <span className="oncall-name">{row.name}</span>}
        <Tag variant="neutral">{t('weekly', { days: primary?.rotationDays ?? 0, day: dayText, time: timeText })}</Tag>
        <Tag variant="neutral">{row.timezone}</Tag>
        {viewerZone !== row.timezone && (
          <Segmented
            label={t('zoneLabel')}
            value={zoneMode}
            onChange={(v) => { setZoneMode(v === 'mine' ? 'mine' : 'schedule'); }}
            options={[{ value: 'schedule', label: t('zoneSchedule') }, { value: 'mine', label: t('zoneMine') }]}
          />
        )}
        <span className="oncall-range">
          <Button variant="ghost" icon={<CaretLeft size={16} aria-hidden="true" />} aria-label={t('prev')} onClick={() => { setPage((p) => p - 1); }} />
          <span>{rangeText}</span>
          <Button variant="ghost" icon={<CaretRight size={16} aria-hidden="true" />} aria-label={t('next')} onClick={() => { setPage((p) => p + 1); }} />
          {page !== 0 && <Button variant="ghost" onClick={() => { setPage(0); }}>{t('today')}</Button>}
        </span>
      </div>
      {viewerZone !== row.timezone && <p className="oncall-quiet">{t('zoneNote', { schedule: row.timezone, mine: viewerZone })}</p>}
      {rows !== null && (
        <p className={onCallNow?.userId == null ? 'oncall-problem' : 'oncall-quiet'}>
          {onCallNow?.userId == null ? t('nowNobody') : t('nowPerson', { name: nameOf(onCallNow.userId) })}
        </p>
      )}
      {board}
      {reorderFailure !== null && <Banner tone="problem" announce="assertive" title={t(reorderFailure)} />}
      <div className="oncall-cards">
        <section className="oncall-card" aria-label={t('rotation')}>
          <span className="oncall-kicker">{t('rotation')}</span>
          {primary !== undefined && rotationOf(primary)}
          {reserve !== undefined && rotationOf(reserve)}
          {!canEdit && <span className="oncall-quiet">{t('noRightHint')}</span>}
        </section>
        <section className="oncall-card" aria-label={t('restrictions')}>
          <span className="oncall-kicker">{t('restrictions')}</span>
          {(primary?.restrictions ?? []).map((r, i) => {
            const w = criticalWindow(r);
            return <span key={i} className="oncall-restriction"><Moon size={16} aria-hidden="true" />{t('restrictionCritical', w)}</span>;
          })}
          {(primary?.restrictions ?? []).length === 0 && <span className="oncall-restriction oncall-quiet">{t('restrictionsNone')}</span>}
          <span className="oncall-restriction"><Airplane size={16} aria-hidden="true" />{t('restrictionVacation')}</span>
          <span className="oncall-restriction"><Bell size={16} aria-hidden="true" />{t('restrictionReminder')}</span>
        </section>
      </div>
      {dialog !== null && core !== null && (
        <OverrideDialog
          source={source}
          scheduleId={row.id}
          timeZone={row.timezone}
          viewerZone={viewerZone}
          schedule={core}
          people={peopleList.filter((p) => peopleIds.has(p.id))}
          complete={win.data?.complete ?? false}
          initial={dialog === 'blank' ? null : dialog}
          now={clock}
          onClose={() => { setDialog(null); }}
          onStale={refresh}
          onDone={(_row, name) => { setDialog(null); setNotice(t('overrideSaved', { name })); refresh(); }}
        />
      )}
    </div>
  );
}

/** In `vite --mode demo` (development only) the screen runs on the fake source: there is no server yet. */
function useDemoSource(): OnCallSource | null {
  const demo = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [source, setSource] = useState<OnCallSource | null>(null);
  useEffect(() => {
    if (!demo) return;
    void import('./fake').then((m) => { setSource(m.createFakeOnCallSource(m.SAMPLE_SCHEDULES, m.SAMPLE_PEOPLE)); });
  }, [demo]);
  return source;
}

export default function OnCallPage() {
  const api = useApi();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const http = useMemo(() => createHttpOnCallSource(api, orgId), [api, orgId]);
  const demo = useDemoSource();
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  if (demoMode && demo === null) return null;
  return <OnCallView source={demo ?? http} />;
}
