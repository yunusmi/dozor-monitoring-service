import { can } from '@dozor/core/config';
import { DAY, HOUR } from '@dozor/core/oncall';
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
import { GearSix } from '@phosphor-icons/react/dist/ssr/GearSix';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { UserSwitch } from '@phosphor-icons/react/dist/ssr/UserSwitch';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ErrorScreen, ListEmpty, isAbort, isApiError, queryKey, useApi, useFormat, useI18n, useSession } from '../../app/public';
// not in app/public yet (T-563 owns): the one sink of the errors the UI survives
import { reportError } from '../../app/report';
import { Avatar } from './Avatar';
import { LayerSettingsDialog } from './LayerSettingsDialog';
import type { SettingsContext } from './layerSettings';
import { OverrideDialog, mayHaveBeenApplied } from './OverrideDialog';
import { OverrideList } from './Overrides';
import { Rotation } from './Rotation';
import { ScheduleDialog } from './ScheduleDialog';
import { messages, type MessageKey } from './messages';
import { DAYS_SHOWN, ORDER_CHECK_DAYS, blockAt, computeRows, shiftSpan, dayHours, initials, makeGrid, orderProblem, positionOf, problemsOf, toCoreSchedule, weekStart, gridFrom, gridTo, type Block, type Grid } from './model';
import { clockShort, criticalWindow, formatDay, formatDayHead, formatInstant, weekdayName } from './present';
import { createHttpOnCallSource, type LayerRow, type OnCallSource, type ScheduleRow, type VacationItem, type VacationReason } from './source';
import { VacationCalendar } from './VacationCalendar';
import './oncall.css';

/** BUSINESS_LOGIC 1: schedules are edited by engineers and above; a member limited to some environments edits no company-level setting (Q-39, Q-51). */
export function canEditSchedules(role: string | undefined, unrestrictedScope: boolean | undefined): boolean {
  // the rule lives in core (`schedules.manage`): an unknown or missing role gets nothing, a limited scope gets nothing company-level
  return can({ role: role ?? '', envScope: unrestrictedScope === true ? null : [] }, 'schedules.manage');
}

const NOBODY_KEYS: Readonly<Record<string, MessageKey>> = { same_as_primary: 'nobodyReserve', all_on_vacation: 'nobodyAll_on_vacation' };
const REASON_KEYS: Readonly<Record<VacationReason, MessageKey>> = { left_company: 'vacationReason_left_company', vacation: 'vacationReason_vacation', other: 'vacationReason_other' };

/** What the screen says about a refused save of a rotation order, and whether its data must be read again. */
export interface ReorderFailure {
  readonly key: MessageKey;
  readonly refresh: boolean;
}

/**
 * The refusals of `PATCH /schedules/{id}/layers/{kind}` (see source.ts). Every refusal that may come from data changed since the screen
 * read it (Q-40 with a new override, a person who left, a deleted schedule or layer, `conflict`: the order was replaced since this screen
 * read it, T-367) reads the data again. The draft stays for a new try, except after a `conflict`: the refresh brings the other order and
 * the rotation drops the draft built on the old one (and says so).
 */
export function reorderFailureKey(error: unknown): ReorderFailure {
  if (mayHaveBeenApplied(error)) return { key: 'failMaybe', refresh: true };
  if (isApiError(error)) {
    switch (error.code) {
      case 'forbidden':
      case 'insufficient_scope':
      case 'env_scope_denied':
        return { key: 'failForbidden', refresh: false };
      case 'invalid_state':
        return { key: 'orderRefusedSamePerson', refresh: true };
      case 'validation_failed':
        return error.field?.startsWith('body.members[') === true ? { key: 'orderUnknownMember', refresh: true } : { key: 'orderValidation', refresh: false };
      case 'not_found':
        return { key: 'orderGone', refresh: true };
      case 'conflict':
        return { key: 'orderConflict', refresh: true };
      default:
        break;
    }
  }
  return { key: 'failGeneric', refresh: false };
}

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

/** A refusal of rights: the same three codes as a refused save (reorderFailureKey). */
const isForbidden = (error: unknown): boolean => isApiError(error) && (error.code === 'forbidden' || error.code === 'insufficient_scope' || error.code === 'env_scope_denied');

const retryable = (count: number, error: unknown): boolean => !isAbort(error) && !(isApiError(error) && error.status >= 400 && error.status < 500) && count < 1;

interface VacationListProps {
  /** Undefined while loading. */
  readonly rows: readonly VacationItem[] | undefined;
  /** The read of the shown window failed. */
  readonly failed: boolean;
  /** The read of the next ORDER_CHECK_DAYS (the order check of an editor) failed. */
  readonly aheadFailed: boolean;
  /** Reads again whatever failed (both reads). */
  readonly onRetry: () => void;
  /** The shown days: [from, to). */
  readonly from: number;
  readonly to: number;
  /** The text of one row; `whole` = the vacation covers every shown day. */
  readonly describe: (v: VacationItem, whole: boolean) => string;
}

/** The vacations of `GET .../vacations` that touch the shown days, under the "vacations skip the shift" line of the mockup. */
function VacationList({ rows, failed, aheadFailed, onRetry, from, to, describe }: VacationListProps) {
  const t = messages.useT();
  const retry = <Button variant="ghost" aria-label={t('vacationsRetryLabel')} onClick={onRetry}>{t('vacationsRetry')}</Button>;
  // The read ahead serves only the order check, which then warns instead of blocking: a warning, not an error. Its live region stays
  // mounted (a region that appears with its text is often not read); empty, it takes no room in the card.
  const ahead = (
    <LiveNotice shown={aheadFailed && !failed}>
      <Banner tone="notice" icon={<Warning size={20} />} title={t('vacationsAheadFailed', { days: ORDER_CHECK_DAYS })} action={retry} />
    </LiveNotice>
  );
  let body;
  if (failed) {
    body = (
      <div className="oncall-vacations-state">
        <span role="alert" className="oncall-problem">{t('vacationsFailed')}</span>
        {retry}
      </div>
    );
  } else if (rows === undefined) body = <span role="status" className="oncall-quiet">{t('vacationsLoading')}</span>;
  else {
    const shown = rows.filter((v) => v.startsAt < to && from < v.endsAt);
    body = shown.length === 0 ? <span className="oncall-quiet">{t('vacationsNone')}</span> : (
      <ul className="oncall-vacations" aria-label={t('vacationsLabel')}>
        {shown.map((v, i) => <li key={`${v.userId}:${String(v.startsAt)}:${String(i)}`}>{describe(v, v.startsAt <= from && v.endsAt >= to)}</li>)}
      </ul>
    );
  }
  return (
    <>
      {body}
      {ahead}
    </>
  );
}

/**
 * A polite live region that is always mounted and shows its content only when `shown`; hidden (visually only) and empty otherwise, so
 * a flex parent gives it no gap. A region mounted together with its text is often not announced.
 */
function LiveNotice({ shown, children }: { readonly shown: boolean; readonly children: React.ReactNode }) {
  return <div role="status" className={shown ? undefined : 'dz-sr-only'}>{shown ? children : null}</div>;
}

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

  const schedulesKey = queryKey(scope, 'oncall', 'schedules');
  const schedules = useQuery({ queryKey: schedulesKey, queryFn: ({ signal }) => source.list(signal), retry: retryable });
  const people = useQuery({ queryKey: queryKey(scope, 'oncall', 'people'), queryFn: ({ signal }) => source.people(signal), retry: retryable });

  const [chosen, setChosen] = useState<string | null>(null);
  const [zoneMode, setZoneMode] = useState<ZoneMode>('schedule');
  const [page, setPage] = useState(0);
  const [dialog, setDialog] = useState<{ startsAt: number; endsAt: number } | 'blank' | null>(null);
  const [notice, setNotice] = useState('');
  const [reorderFailure, setReorderFailure] = useState<MessageKey | null>(null);
  const [reorderBusy, setReorderBusy] = useState<LayerRow['kind'] | null>(null);
  // T-387: the layer whose settings dialog is open
  const [settingsFor, setSettingsFor] = useState<LayerRow['kind'] | null>(null);
  const [drafts, setDrafts] = useState<Partial<Record<LayerRow['kind'], readonly string[]>>>({});
  const [creating, setCreating] = useState(false);
  // after a schedule is created the opener may be gone (the empty state): the focus then goes to the title, never to the page
  const [created, setCreated] = useState(0);
  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (created === 0) return;
    const at = document.activeElement;
    if (at === null || at === document.body || !at.isConnected) titleRef.current?.focus();
  }, [created]);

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
  // Vacations of the shown window (the list and the planned rows) and, for an editor, of the next ORDER_CHECK_DAYS (the Q-40 check of
  // a new order looks that far ahead, the server too). A failed read leaves the board as it is; the order check then only warns.
  const vac = useQuery({
    queryKey: queryKey(scope, 'oncall', 'vacations', rowId, String(winFrom), String(winTo)),
    queryFn: ({ signal }) => source.vacations(rowId, winFrom, winTo, signal),
    enabled: row !== undefined && grid !== null,
    retry: retryable,
  });
  const checkFrom = Math.floor(clock / HOUR) * HOUR;
  // Two hours more: the check runs from the clock itself, which is up to an hour past checkFrom, and the read of this hour still covers
  // the whole check of the next hour while the read of that one loads (T-460).
  const checkTo = checkFrom + ORDER_CHECK_DAYS * DAY + 2 * HOUR;
  const aheadPrefix = queryKey(scope, 'oncall', 'vacations', rowId);
  const checkVac = useQuery({
    queryKey: [...aheadPrefix, String(checkFrom), String(checkTo)],
    // the read carries its own range: a stand-in of another hour says what it covers
    queryFn: async ({ signal }) => ({ from: checkFrom, to: checkTo, items: await source.vacations(rowId, checkFrom, checkTo, signal) }),
    enabled: row !== undefined && canEdit,
    retry: retryable,
    // the key moves every hour: the read of the previous hour of the SAME schedule stands in until the new one arrives
    placeholderData: (previous, query) => (query !== undefined && aheadPrefix.every((part, i) => query.queryKey[i] === part) ? previous : undefined),
  });
  const ahead = checkVac.data?.items;
  // The vacations ahead are KNOWN when the read covers the whole check, from the clock ORDER_CHECK_DAYS on: the read of this hour always
  // does, the stand-in of the previous hour does too (T-460: a blocking order does not turn into a warning on each change of the hour
  // and back). An older stand-in (the read of the hour before failed) still feeds the checks, but they then only warn.
  const aheadKnown = checkVac.isSuccess && checkVac.data.from <= clock && checkVac.data.to >= clock + ORDER_CHECK_DAYS * DAY;

  const refresh = (): void => { void client.invalidateQueries({ queryKey: queryKey(scope, 'oncall') }); };
  const peopleList = people.data ?? [];
  // A person who left the company is no longer in the member list; the vacations of the API say who they are.
  const departed = new Set([...(vac.data ?? []), ...(ahead ?? [])].filter((v) => v.reason === 'left_company').map((v) => v.userId));
  const nameOf = (id: string | null): string => {
    if (id === null) return '';
    const found = peopleList.find((p) => p.id === id)?.name;
    if (found !== undefined) return found;
    return departed.has(id) ? t('formerMember') : t('unknownPerson');
  };

  const core = useMemo(
    () => (row === undefined || win.data === undefined ? null : toCoreSchedule(row, win.data.overrides, [...win.data.vacations, ...(vac.data ?? [])])),
    [row, win.data, vac.data],
  );
  const invalid = core !== null && problemsOf(core).length > 0;
  // The failure of the computation is kept for the error page: it is a 500 of the interface (ERRORS.md), not of the network.
  // «Повторить» counts an attempt, so the rows are computed again even when the refetch brings the same data.
  const [attempt, setAttempt] = useState(0);
  const computed = useMemo((): { rows: ReturnType<typeof computeRows> | null; failure: unknown } => {
    if (core === null || grid === null || invalid) return { rows: null, failure: null };
    try {
      return { rows: computeRows(core, grid, win.data?.server), failure: null };
    } catch (failure) {
      return { rows: null, failure };
    }
    // `attempt` only forces the recomputation
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [core, grid, invalid, win.data?.server, attempt]);
  const rows = computed.rows;
  // surfaced once per failure (not swallowed); the ref keeps a strict-mode second run of the effect from reporting it twice
  const reportedFailure = useRef<unknown>(null);
  useEffect(() => {
    if (computed.failure === null || reportedFailure.current === computed.failure) return;
    reportedFailure.current = computed.failure;
    reportError(computed.failure);
  }, [computed.failure]);

  // The overrides of the shown days with their ids (the list and its Delete, T-367).
  const shownFrom = grid === null ? 0 : gridFrom(grid);
  const shownTo = grid === null ? 0 : gridTo(grid);
  const ovr = useQuery({
    queryKey: queryKey(scope, 'oncall', 'overrides', rowId, String(shownFrom), String(shownTo)),
    queryFn: ({ signal }) => source.overrides(rowId, shownFrom, shownTo, signal),
    enabled: row !== undefined && grid !== null,
    retry: retryable,
  });

  // What the Q-40 check of the settings of a layer sees (T-387), the same knowledge as the check of a new order: blocking only when the
  // screen saw every override and the vacations ahead. One object per change of the data or of the clock (once a minute): the check
  // of the dialog looks ORDER_CHECK_DAYS ahead and runs again only when this changes.
  const settingsContext = useMemo<SettingsContext>(
    () => ({
      overrides: win.data?.overrides ?? [],
      vacations: [...(win.data?.vacations ?? []), ...(ahead ?? [])],
      now: clock,
      sure: aheadKnown && win.data?.complete === true,
    }),
    [win.data, ahead, aheadKnown, clock],
  );

  const reorder = async (kind: LayerRow['kind'], members: readonly string[], expected: readonly string[]): Promise<boolean> => {
    if (row === undefined) return false;
    setReorderBusy(kind);
    setReorderFailure(null);
    try {
      const saved = await source.reorderMembers(row.id, kind, members, expected);
      // the answer is the schedule as stored: the rotation shows it at once, the refresh brings the rows
      client.setQueryData<readonly ScheduleRow[]>(schedulesKey, (old) => old?.map((s) => (s.id === saved.id ? saved : s)));
      setNotice(t('orderSaved'));
      setDrafts((d) => ({ ...d, [kind]: undefined }));
      refresh();
      return true;
    } catch (error) {
      if (!isAbort(error)) {
        const failure = reorderFailureKey(error);
        if (failure.refresh) refresh();
        setReorderFailure(failure.key);
      }
    } finally {
      setReorderBusy(null);
    }
    return false;
  };

  // A failed RE-read keeps the data shown (and an open new-schedule dialog with its key and draft, see `frame` below): only a first read
  // that failed is an error screen.
  if (schedules.isError && schedules.data === undefined) return isForbidden(schedules.error) ? <ErrorScreen kind="forbidden" /> : <ErrorScreen kind="server" error={schedules.error} headingLevel={2} onRetry={() => { void schedules.refetch(); }} />;
  if (schedules.isPending || people.isPending) return <p role="status" className="oncall-quiet oncall-pad">{t('loading')}</p>;
  if (people.isError && people.data === undefined) return isForbidden(people.error) ? <ErrorScreen kind="forbidden" /> : <ErrorScreen kind="server" error={people.error} headingLevel={2} onRetry={() => { void people.refetch(); }} />;

  // R1 mockup: «Подмена» (ghost) and «+ Расписание» (primary) at the right of the title. With no schedule at all the empty state's own
  // «Создать расписание» is the one step, so the header does not repeat it.
  const header = (
    <div className="oncall-head">
      <h1 className="oncall-title" tabIndex={-1} ref={titleRef}>{t('title')}</h1>
      {/* The two tabs of the mockup are two pages (R1 here, R2 its own route): a navigation with the current page marked, not an ARIA
          tablist with panels. The kit has no router link with the look of a button (ButtonLink is a plain <a href> that reloads the
          app), so the link keeps the button classes, as the other in-app links of the web app do. */}
      <nav aria-label={t('tabsLabel')} className="oncall-head">
        <span className="oncall-tab" aria-current="page">{t('tabSchedules')}</span>
        <Link to="/settings/escalation" className="dz-btn dz-btn-ghost">{t('tabPolicies')}</Link>
      </nav>
      <VacationCalendar key={JSON.stringify([orgId, rowId, zone, canEdit])} orgId={orgId} people={peopleList} zone={row?.timezone ?? viewerZone} today={clock} source={source} canEdit={canEdit} />
      {canEdit && row !== undefined && (
        <span className="oncall-add">
          <Button variant="ghost" icon={<UserSwitch size={16} aria-hidden="true" />} onClick={() => { setDialog('blank'); }}>{t('override')}</Button>
          <Button variant="primary" icon={<Plus size={16} aria-hidden="true" />} aria-label={t('newScheduleLabel')} onClick={() => { setCreating(true); }}>{t('newSchedule')}</Button>
        </span>
      )}
    </div>
  );
  const status = <p role="status" className="dz-sr-only">{notice}</p>;
  // A failed RE-read of the schedules or the people keeps the last data on screen: the screen says that it is not fresh (T-386), and
  // after a refusal of rights (revoked meanwhile) that a retry will not help.
  const staleQuery = [schedules, people].find((q) => q.isError && q.data !== undefined);
  const staleForbidden = staleQuery !== undefined && isForbidden(staleQuery.error);
  const stale = (
    <LiveNotice shown={staleQuery !== undefined}>
      <Banner
        tone="notice"
        icon={<Warning size={20} />}
        title={t(staleForbidden ? 'staleForbidden' : 'staleFailed')}
        action={staleForbidden ? undefined : (
          <Button
            variant="ghost"
            aria-label={t('staleRetryLabel')}
            onClick={() => {
              if (schedules.isError) void schedules.refetch();
              if (people.isError) void people.refetch();
            }}
          >
            {t('vacationsRetry')}
          </Button>
        )}
      />
    </LiveNotice>
  );
  const createDialog = creating && (
    <ScheduleDialog
      source={source}
      people={peopleList}
      timeZone={viewerZone}
      now={clock}
      onClose={() => { setCreating(false); }}
      onStale={refresh}
      onDone={(saved) => {
        // the answer is the schedule as stored: it is shown at once (chosen), the refresh brings the rest
        client.setQueryData<readonly ScheduleRow[]>(schedulesKey, (old) => [...(old ?? []).filter((s) => s.id !== saved.id), saved]);
        setChosen(saved.id);
        setPage(0);
        setDrafts({});
        setReorderFailure(null);
        setCreating(false);
        setNotice(t('created', { name: saved.name }));
        setCreated((n) => n + 1);
        refresh();
      }}
    />
  );

  // The one frame of both views (no schedule / a schedule): the new-schedule dialog stands at the SAME place in both, so it is not
  // remounted when its own create (or a refresh after an unknown outcome) brings the first schedule and the view switches. A remount
  // would lose the Idempotency-Key of the action, the draft and the "may already be created" banner, and a retry could create a second
  // schedule.
  const frame = (body: React.ReactNode) => (
    <div className="oncall-page">
      {header}
      {status}
      {stale}
      {body}
      {createDialog}
    </div>
  );

  if (row === undefined) {
    // ListEmpty shows the button only to a member who may create (engineer and above, no environment limit)
    return frame(canEdit ? <ListEmpty kind="schedules" note={t('emptyHint')} onAction={() => { setCreating(true); }} /> : <ListEmpty kind="schedules" note={t('emptyHint')} />);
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
      // another schedule is another list: its draft never carries over (and is not mistaken for a change made by somebody else)
      key={`${row.id}:${layer.kind}`}
      heading={reserve === undefined ? t('rotation') : t('rotationLayer', { layer: layerName(layer.kind) })}
      members={layer.members}
      nameOf={nameOf}
      hint={canEdit ? t('rotationHint', { days: layer.rotationDays, day: dayText, time: timeText }) : t('rotationHintReadOnly', { days: layer.rotationDays, day: dayText, time: timeText })}
      canEdit={canEdit}
      busy={reorderBusy !== null}
      people={peopleList}
      addLabel={reserve === undefined ? t('addPerson') : t('addPersonLayer', { layer: layerName(layer.kind) })}
      problem={(() => {
        const draft = drafts[layer.kind];
        if (draft === undefined) return null;
        const p = orderProblem(row, win.data?.overrides ?? [], [...(win.data?.vacations ?? []), ...(ahead ?? [])], layer.kind, draft, clock);
        if (p === null) return null;
        // a broken schedule is broken whatever the data; Q-40 blocks only when the screen saw every override and the vacations ahead,
        // otherwise it warns and the server decides (its 409 invalid_state has its own text)
        if (p === 'invalidSchedule') return { text: t('orderInvalid'), blocking: true };
        const sure = aheadKnown && win.data?.complete === true;
        return { text: t(sure ? 'orderSamePerson' : 'orderSamePersonMaybe'), blocking: sure };
      })()}
      onDraft={(members) => { setDrafts((d) => ({ ...d, [layer.kind]: members ?? undefined })); }}
      onSave={(members, expected) => reorder(layer.kind, members, expected)}
    />
  );
  // T-387: the opener of the settings of a layer, under its rotation (an editor only)
  const settingsButton = (layer: LayerRow) => (
    <span className="oncall-settings-open">
      <Button variant="ghost" icon={<GearSix size={16} aria-hidden="true" />} aria-label={t('settingsOpenLabel', { layer: layerName(layer.kind) })} onClick={() => { setSettingsFor(layer.kind); }}>
        {t('settingsOpen')}
      </Button>
    </span>
  );
  const settingsLayer = settingsFor === null ? undefined : row.layers.find((l) => l.kind === settingsFor);

  let board;
  if (win.isError) board = <ErrorScreen kind="server" error={win.error} headingLevel={2} onRetry={() => { void win.refetch(); }} />;
  else if (grid === null) board = <Banner tone="problem" title={t('invalidTitle')}>{t('invalidText')}</Banner>;
  else if (win.isPending) board = <p role="status" className="oncall-quiet oncall-pad">{t('loading')}</p>;
  else if (invalid) board = <Banner tone="problem" title={t('invalidTitle')}>{t('invalidText')}</Banner>;
  else if (rows === null) board = <ErrorScreen kind="server" error={computed.failure} headingLevel={2} onRetry={() => { setAttempt((n) => n + 1); void win.refetch(); }} />;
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
                      <Avatar initials={b.userId === null ? '–' : initials(name)} />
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
  return frame(
    <>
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
          {canEdit && primary !== undefined && settingsButton(primary)}
          {reserve !== undefined && rotationOf(reserve)}
          {canEdit && reserve !== undefined && settingsButton(reserve)}
          {!canEdit && <span className="oncall-quiet">{t('noRightHint')}</span>}
        </section>
        <section className="oncall-card" aria-label={t('restrictions')}>
          <span className="oncall-kicker">{t('restrictions')}</span>
          {(primary?.restrictions ?? []).map((r, i) => {
            const w = criticalWindow(r);
            return <span key={`p${String(i)}`} className="oncall-restriction"><Moon size={16} aria-hidden="true" />{t('restrictionCritical', w)}</span>;
          })}
          {(reserve?.restrictions ?? []).map((r, i) => {
            const w = criticalWindow(r);
            return <span key={`s${String(i)}`} className="oncall-restriction"><Moon size={16} aria-hidden="true" />{t('restrictionCriticalReserve', w)}</span>;
          })}
          {(primary?.restrictions ?? []).length === 0 && (reserve?.restrictions ?? []).length === 0 && <span className="oncall-restriction oncall-quiet">{t('restrictionsNone')}</span>}
          <span className="oncall-restriction"><Airplane size={16} aria-hidden="true" />{t('restrictionVacation')}</span>
          {grid !== null && (
            <VacationList
              rows={vac.data}
              failed={vac.isError}
              aheadFailed={checkVac.isError}
              onRetry={() => {
                void vac.refetch();
                if (canEdit) void checkVac.refetch();
              }}
              from={gridFrom(grid)}
              to={gridTo(grid)}
              describe={(v, whole) => t('vacationItem', {
                name: nameOf(v.userId),
                reason: t(REASON_KEYS[v.reason]),
                period: whole ? t('vacationWhole') : t('range', { from: formatInstant(locale, zone, v.startsAt), to: formatInstant(locale, zone, v.endsAt) }),
              })}
            />
          )}
          <span className="oncall-restriction"><Bell size={16} aria-hidden="true" />{t('restrictionReminder')}</span>
        </section>
        {grid !== null && (
          <OverrideList
            // another schedule: no note or open confirmation of the previous one carries over
            key={row.id}
            source={source}
            scheduleId={row.id}
            rows={ovr.data}
            failed={ovr.isError}
            onRetry={() => { void ovr.refetch(); }}
            now={clock}
            canEdit={canEdit}
            nameOf={nameOf}
            periodOf={(o) => t('range', { from: formatInstant(locale, zone, o.startsAt), to: formatInstant(locale, zone, o.endsAt) })}
            onChanged={refresh}
          />
        )}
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
      {settingsLayer !== undefined && (
        <LayerSettingsDialog
          // another schedule or layer is another form: nothing of the previous one carries over
          key={`${row.id}:${settingsLayer.kind}`}
          source={source}
          row={row}
          layer={settingsLayer}
          layerName={layerName(settingsLayer.kind)}
          context={settingsContext}
          onClose={() => { setSettingsFor(null); }}
          onStale={refresh}
          onDone={(saved) => {
            // the answer is the schedule as stored: the board, the tags and the cards follow it at once, the refresh brings the server rows
            client.setQueryData<readonly ScheduleRow[]>(schedulesKey, (old) => old?.map((s) => (s.id === saved.id ? saved : s)));
            setSettingsFor(null);
            setNotice(t('settingsSaved'));
            refresh();
          }}
          onHandoffSaved={(saved) => {
            // T-429: the moved anchor and the turned lists are shown at once; the dialog stays open for the settings of the layer
            client.setQueryData<readonly ScheduleRow[]>(schedulesKey, (old) => old?.map((s) => (s.id === saved.id ? saved : s)));
            setNotice(t('handoffSaved'));
            refresh();
          }}
        />
      )}
    </>,
  );
}

/** In `vite --mode demo` (development only) the screen runs on the fake source: there is no server yet. */
function useDemoSource(): OnCallSource | null {
  const demo = import.meta.env.DOZOR_DEMO_DATA;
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
  const demoMode = import.meta.env.DOZOR_DEMO_DATA;
  if (demoMode && demo === null) return null;
  return <OnCallView source={demo ?? http} />;
}
