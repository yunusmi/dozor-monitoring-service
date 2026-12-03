import { Dialog } from '@dozor/ui/dialog';
import { Input } from '@dozor/ui/input';
import { useNavigate } from '@tanstack/react-router';
import { Fragment, Suspense, lazy, useEffect, useId, useMemo, useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode } from 'react';
import type { PaletteSearchItem, PaletteSearchProps, PaletteSearchReport } from '../features/contract';
import { appMessages } from '../i18n/app-messages';
import { Boundary } from '../Boundary';
import { useRefT } from '../i18n/useRefT';
import { canAccess, canWithRole } from '../session/access';
import { useRegistry, useSessionState } from '../services';

type Loader = () => Promise<{ readonly default: ComponentType<PaletteSearchProps> }>;

/** One selectable line of the list: a command of the app or an entity found by a feature (X6). */
type Row =
  | { readonly kind: 'command'; readonly key: string; readonly item: PaletteItem }
  | { readonly kind: 'entity'; readonly key: string; readonly item: PaletteSearchItem; readonly settled: boolean };

/** What a feature's palette search that failed (its chunk did not load, or it threw) turns into: a failed, settled report. */
function ProviderFailed({ featureId, term, onReport }: { featureId: string; term: string; onReport: (featureId: string, report: PaletteSearchReport) => void }) {
  useEffect(() => {
    onReport(featureId, { items: [], settled: true, answers: term, failed: true });
  }, [featureId, term, onReport]);
  return null;
}

/**
 * The lazy component is made per opening of the palette (`session`), so a chunk that failed to load (offline, a 404 after a deploy) is
 * asked for again the next time, not cached as failed until a reload. A failure stays inside this boundary and never reaches the shell.
 */
function SearchProvider({ featureId, load, query, session, onReport }: { featureId: string; load: Loader; query: string; session: number; onReport: (featureId: string, report: PaletteSearchReport) => void }) {
  const Provider = useMemo(() => lazy(load), [load, session]); // eslint-disable-line react-hooks/exhaustive-deps
  const report = useMemo(() => (r: PaletteSearchReport): void => { onReport(featureId, r); }, [featureId, onReport]);
  return (
    <Boundary resetKey={session} fallback={<ProviderFailed featureId={featureId} term={query.trim()} onReport={onReport} />}>
      <Suspense fallback={null}>
        <Provider query={query} onReport={report} />
      </Suspense>
    </Boundary>
  );
}

export interface PaletteItem {
  readonly id: string;
  readonly label: string;
  readonly keywords: string;
  readonly run: () => void;
}

export const MAX_PALETTE_RESULTS = 50;

/** Every word of the query must occur in the label or the keywords (case-insensitive); empty query = everything. */
export function filterItems(items: readonly PaletteItem[], query: string): PaletteItem[] {
  const words = query.toLocaleLowerCase().split(/\s+/).filter((w) => w !== '');
  return items
    .filter((item) => {
      const hay = `${item.label} ${item.keywords}`.toLocaleLowerCase();
      return words.every((w) => hay.includes(w));
    })
    .slice(0, MAX_PALETTE_RESULTS);
}

/** Commands of the features plus the navigation entries, limited to what the current role may open. */
export function usePaletteItems(): PaletteItem[] {
  const registry = useRegistry();
  const state = useSessionState();
  const refT = useRefT();
  const navigate = useNavigate();
  return useMemo(() => {
    const items: PaletteItem[] = [];
    const seenTargets = new Set<string>();
    const go = (to: string) => () => { void navigate({ to }); };
    for (const cmd of registry.commands) {
      if (cmd.action.kind === 'navigate') {
        const target = cmd.action.to;
        const route = registry.routes.find((r) => r.path === target);
        if (route === undefined || !canAccess(route.access, state) || !canWithRole(cmd.minRole, state, cmd.unrestrictedScope === true)) continue;
        seenTargets.add(target);
        items.push({ id: cmd.id, label: refT(cmd.label), keywords: cmd.keywords === undefined ? '' : refT(cmd.keywords), run: go(target) });
      } else {
        if (!canWithRole(cmd.minRole, state, cmd.unrestrictedScope === true) || cmd.minRole === undefined) continue;
        items.push({ id: cmd.id, label: refT(cmd.label), keywords: cmd.keywords === undefined ? '' : refT(cmd.keywords), run: cmd.action.run });
      }
    }
    for (const nav of registry.navigation) {
      const route = registry.routes.find((r) => r.path === nav.to);
      if (route === undefined || !canAccess(route.access, state) || seenTargets.has(nav.to)) continue;
      items.push({ id: nav.id, label: refT(nav.label), keywords: '', run: go(nav.to) });
    }
    return items.sort((a, b) => a.label.localeCompare(b.label));
  }, [registry, state, refT, navigate]);
}

export function Palette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = appMessages.useT();
  const items = usePaletteItems();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const optionId = (key: string): string => `${listId}-o-${key}`;
  const headingId = (groupId: string): string => `${listId}-h-${groupId}`;
  const registry = useRegistry();
  const [session, setSession] = useState(0);
  const [reports, setReports] = useState<Readonly<Record<string, PaletteSearchReport>>>({});
  const onReport = useMemo(() => (featureId: string, report: PaletteSearchReport): void => { setReports((all) => ({ ...all, [featureId]: report })); }, []);
  const term = query.trim();
  const commands = useMemo(() => filterItems(items, query), [items, query]);
  // Typed text: what was FOUND comes first (the first entity is the active row), the commands after it. Without text: commands only.
  const results = useMemo<Row[]>(() => {
    const rows: Row[] = [];
    if (term !== '') {
      for (const p of registry.paletteSearch) {
        const report = reports[p.featureId];
        if (report === undefined) continue;
        // Rows of an older query, or of a request still running, are shown (the list does not flicker) but do nothing when chosen.
        const settled = report.settled && report.answers === term;
        for (const item of report.items) rows.push({ kind: 'entity', key: `${p.featureId}:${item.id}`, item, settled });
      }
    }
    for (const item of commands) rows.push({ kind: 'command', key: item.id, item });
    return rows;
  }, [commands, term, registry.paletteSearch, reports]);
  // consecutive rows of one group share a heading; commands get theirs only when entities are shown above them
  const groups = useMemo(() => {
    const out: { readonly id: string; readonly label: string | null; readonly rows: { readonly row: Row; readonly index: number }[] }[] = [];
    results.forEach((row, index) => {
      const label = row.kind === 'entity' ? row.item.group : results.some((r) => r.kind === 'entity') ? t('paletteCommands') : null;
      const last = out[out.length - 1];
      if (last !== undefined && last.label === label) last.rows.push({ row, index });
      else out.push({ id: `g${out.length}`, label, rows: [{ row, index }] });
    });
    return out;
  }, [results, t]);
  const active = results[Math.min(index, Math.max(0, results.length - 1))];
  const pending = term !== '' && registry.paletteSearch.some((p) => {
    const r = reports[p.featureId];
    return r === undefined || !r.settled || r.answers !== term;
  });
  const searchFailed = term !== '' && registry.paletteSearch.some((p) => reports[p.featureId]?.failed === true);

  // closed from outside (Ctrl+K again, a route change): the next opening starts empty
  useEffect(() => {
    if (!open) {
      setQuery('');
      setIndex(0);
      setReports({});
      // the next opening asks for a feature's search chunk again, even if it failed this time
      setSession((n) => n + 1);
    }
  }, [open]);
  // the active option stays visible in a long list
  const activeId = active === undefined ? undefined : optionId(active.key);
  useEffect(() => {
    if (activeId !== undefined) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  const close = (): void => {
    setQuery('');
    setIndex(0);
    setReports({});
    onClose();
  };
  const choose = (row: Row): void => {
    // Rows of an older query must not open anything, by the keyboard or by the mouse alike.
    if (row.kind === 'entity' && !row.settled) return;
    close();
    row.item.run();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setIndex((i) => (results.length === 0 ? 0 : (i + 1) % results.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setIndex((i) => (results.length === 0 ? 0 : (i - 1 + results.length) % results.length));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setIndex(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setIndex(Math.max(0, results.length - 1));
    } else if (e.key === 'Enter' && active !== undefined) {
      e.preventDefault();
      choose(active);
    }
  };

  return (
    <Dialog open={open} onClose={close} title={t('paletteTitle')} initialFocus={inputRef} className="app-palette">
      <Input
        ref={inputRef}
        role="combobox"
        aria-label={t('paletteLabel')}
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        autoComplete="off"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
          if (e.target.value.trim() === '') setReports({});
        }}
        onKeyDown={onKeyDown}
      />
      {term !== '' && registry.paletteSearch.map((p) => (
        <Fragment key={p.featureId}>
          <SearchProvider featureId={p.featureId} load={p.load} query={query} session={session} onReport={onReport} />
        </Fragment>
      ))}
      <div id={listId} role="listbox" aria-label={t('paletteTitle')} aria-busy={pending ? true : undefined} className="app-palette-list">
        {groups.map((g) => {
          const options: ReactNode = g.rows.map(({ row, index: i }) => (
            <div
              key={row.key}
              id={optionId(row.key)}
              role="option"
              aria-selected={row === active}
              aria-disabled={row.kind === 'entity' && !row.settled ? true : undefined}
              className="app-palette-item"
              onMouseEnter={() => { setIndex(i); }}
              onClick={() => { choose(row); }}
            >
              {row.kind === 'entity' && row.item.icon !== undefined && <span className="app-palette-icon" aria-hidden="true">{row.item.icon}</span>}
              <span className="app-palette-label">{row.item.label}</span>
              {row.kind === 'entity' && row.item.hint !== null && <span className="app-palette-hint dz-text-muted">{row.item.hint}</span>}
            </div>
          ));
          if (g.label === null) return <Fragment key={g.id}>{options}</Fragment>;
          return (
            <div key={g.id} role="group" aria-labelledby={headingId(g.id)} className="app-palette-groupbox">
              <span id={headingId(g.id)} className="app-palette-group dz-text-muted">{g.label}</span>
              {options}
            </div>
          );
        })}
      </div>
      <p role="status" className="app-palette-status dz-text-muted">
        {searchFailed ? t('paletteSearchFailed') : pending && results.length === 0 ? t('paletteSearching') : results.length === 0 ? t('paletteEmpty') : t('paletteResults', { count: results.length })}
      </p>
    </Dialog>
  );
}
