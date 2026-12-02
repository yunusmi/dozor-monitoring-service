import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { Input } from '@dozor/ui/input';
import { Tag } from '@dozor/ui/tag';
import { CalendarDots } from '@phosphor-icons/react/dist/ssr/CalendarDots';
import { Cube } from '@phosphor-icons/react/dist/ssr/Cube';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/ssr/MagnifyingGlass';
import { Plus } from '@phosphor-icons/react/dist/ssr/Plus';
import { Pulse } from '@phosphor-icons/react/dist/ssr/Pulse';
import { Siren } from '@phosphor-icons/react/dist/ssr/Siren';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { isAbort, queryKey, useSession } from '../../app/public';
import { offeredActions, type SearchAction } from './actions';
import { messages } from './messages';
import { hitPath, type SearchHit, type SearchKind, type SearchSource } from './source';
import './search.css';

type GroupId = SearchKind | 'action';
const GROUP_ORDER: readonly GroupId[] = ['service', 'incident', 'check', 'schedule', 'action'];
const GROUP_TITLE = { service: 'groupService', incident: 'groupIncident', check: 'groupCheck', schedule: 'groupSchedule', action: 'groupAction' } as const;
const ICONS: Record<GroupId, ReactNode> = {
  service: <Cube size={17} />,
  incident: <Siren size={17} />,
  check: <Pulse size={17} />,
  schedule: <CalendarDots size={17} />,
  action: <Plus size={17} />,
};

interface Row {
  readonly id: string;
  readonly group: GroupId;
  readonly label: string;
  readonly hint: string | null;
  readonly go: () => void;
}

export interface SearchBoxProps {
  source: SearchSource;
  /** Wait after the last key before asking the server. */
  debounceMs?: number;
  autoFocus?: boolean;
  /** Escape in an empty field (a first Escape clears a filled one). */
  onEscape?: () => void;
  /** After a row was chosen (a dialog closes itself here). */
  onChosen?: () => void;
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (ms <= 0) {
      setDebounced(value);
      return undefined;
    }
    const timer = setTimeout(() => { setDebounced(value); }, ms);
    return () => { clearTimeout(timer); };
  }, [value, ms]);
  return debounced;
}

/** X6. A combobox with a grouped listbox: the focus stays in the field, arrows move `aria-activedescendant`. */
export function SearchBox({ source, debounceMs = 200, autoFocus = false, onEscape, onChosen }: SearchBoxProps) {
  const t = messages.useT();
  const navigate = useNavigate();
  const { company, environment } = useSession();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const term = useDebounced(query.trim(), debounceMs);
  const envId = environment?.id ?? null;

  const result = useQuery({
    queryKey: queryKey({ orgId: company?.id ?? '', envId }, 'search', term),
    queryFn: ({ signal }) => source.search({ query: term, envId, signal }),
    enabled: term !== '',
    placeholderData: keepPreviousData,
    // an abort of the previous keystroke is not a failure; anything else is shown with a retry
    retry: (count, error) => !isAbort(error) && count < 1,
  });
  const settled = term !== '' && term === query.trim() && !result.isFetching;

  const rows = useMemo<Row[]>(() => {
    if (term === '') return [];
    const hits: readonly SearchHit[] = result.data ?? [];
    const go = (to: string, search?: Readonly<Record<string, string>>) => () => { void navigate(search === undefined ? { to } : { to, search }); };
    const list: Row[] = hits.map((h) => ({ id: '', group: h.kind, label: h.title, hint: h.hint, go: go(hitPath(h)) }));
    if (hits.length > 0) {
      const topService = hits.find((h) => h.kind === 'service') ?? null;
      const words = term.toLocaleLowerCase().split(/\s+/).filter((w) => w !== '');
      for (const a of offeredActions({ role: company?.role, unrestrictedScope: company?.unrestrictedScope === true }, topService)) {
        const label = t(a.label, a.params);
        // contextual actions belong to the found service; generic ones only when the words match them
        const contextual = a.params !== undefined;
        const hay = `${label} ${a.keywords === null ? '' : t(a.keywords)}`.toLocaleLowerCase();
        if (!contextual && !words.every((w) => hay.includes(w))) continue;
        list.push(actionRow(a, label, go));
      }
    }
    // The list is shown grouped, so the keyboard must walk it in the SHOWN order (a stable sort keeps the server's order inside a group).
    // Ids come from the position: a server id may repeat or hold spaces, which would break aria-activedescendant.
    return list
      .map((row, i) => ({ row, i }))
      .sort((a, b) => GROUP_ORDER.indexOf(a.row.group) - GROUP_ORDER.indexOf(b.row.group) || a.i - b.i)
      .map(({ row }, position) => ({ ...row, id: `o${position}` }));
  }, [term, result.data, company, navigate, t]);

  const activeIndex = Math.min(index, Math.max(0, rows.length - 1));
  const active = rows[activeIndex];
  const optionId = (row: Row): string => `${baseId}-${row.id}`;
  useEffect(() => {
    if (active !== undefined) document.getElementById(optionId(active))?.scrollIntoView?.({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id]);

  const choose = (row: Row): void => {
    row.go();
    onChosen?.();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
    const n = rows.length;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setIndex(n === 0 ? 0 : (activeIndex + 1) % n);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setIndex(n === 0 ? 0 : (activeIndex - 1 + n) % n);
    } else if (e.key === 'Home' && n > 0 && e.ctrlKey) {
      e.preventDefault();
      setIndex(0);
    } else if (e.key === 'End' && n > 0 && e.ctrlKey) {
      e.preventDefault();
      setIndex(n - 1);
    } else if (e.key === 'Enter' && active !== undefined) {
      e.preventDefault();
      // the rows may still belong to the previous query (debounce, request in flight): never open from those
      if (settled) choose(active);
    } else if (e.key === 'Escape') {
      if (query !== '') {
        e.preventDefault();
        e.stopPropagation();
        setQuery('');
        setIndex(0);
      } else {
        onEscape?.();
      }
    }
  };

  const groups = GROUP_ORDER.map((g) => ({ id: g, rows: rows.filter((r) => r.group === g) })).filter((g) => g.rows.length > 0);
  const failed = result.isError && !isAbort(result.error);
  let status: string;
  if (term === '') status = t('idle');
  else if (failed) status = ''; // the banner (role=alert) says it
  else if (!settled) status = t('searching');
  else if (rows.length === 0) status = t('nothing', { query: term });
  else status = t('found', { count: rows.length });

  return (
    <div className="search-box">
      <div className="search-field">
        <MagnifyingGlass size={19} aria-hidden="true" className="search-field-icon" />
        <Input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-label={t('label')}
          aria-expanded={rows.length > 0}
          aria-controls={`${baseId}-list`}
          aria-autocomplete="list"
          aria-activedescendant={active === undefined ? undefined : optionId(active)}
          autoComplete="off"
          spellCheck={false}
          autoFocus={autoFocus}
          placeholder={t('placeholder')}
          value={query}
          onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
          onKeyDown={onKeyDown}
        />
        <Tag aria-hidden="true">{t('escHint')}</Tag>
      </div>

      {failed && (
        <Banner
          tone="notice"
          icon={<Warning size={20} />}
          title={t('errorTitle')}
          announce="assertive"
          action={<Button variant="ghost" onClick={() => { void result.refetch(); }}>{t('retry')}</Button>}
        >
          {t('errorText')}
        </Banner>
      )}

      <div id={`${baseId}-list`} role="listbox" aria-label={t('listLabel')} aria-busy={term !== '' && !settled && !failed ? true : undefined} hidden={rows.length === 0} className="search-list">
        {groups.map((g) => (
          <div key={g.id} role="group" aria-labelledby={`${baseId}-g-${g.id}`} className="search-group">
            <span id={`${baseId}-g-${g.id}`} className="search-group-title">{t(GROUP_TITLE[g.id])}</span>
            {g.rows.map((row) => (
              <div
                key={row.id}
                id={optionId(row)}
                role="option"
                aria-selected={row === active}
                className="search-item"
                onMouseMove={() => { setIndex(rows.indexOf(row)); }}
                // keep the focus in the field: the click must not blur it before the row is chosen
                onMouseDown={(e) => { e.preventDefault(); }}
                onClick={() => { choose(row); }}
              >
                <span className="search-item-icon" aria-hidden="true">{ICONS[row.group]}</span>
                <span className="search-item-label">{row.label}</span>
                {row.hint !== null && <span className="search-item-hint">{row.hint}</span>}
              </div>
            ))}
          </div>
        ))}
      </div>

      <p role="status" className={term === '' ? 'search-status dz-text-muted' : 'search-status'}>
        {status}
      </p>
      {settled && rows.length === 0 && !failed && <p className="search-status dz-text-muted">{t(envId === null ? 'nothingHintAll' : 'nothingHint')}</p>}
    </div>
  );
}

function actionRow(a: SearchAction, label: string, go: (to: string, search?: Readonly<Record<string, string>>) => () => void): Row {
  return { id: `action:${a.id}`, group: 'action', label, hint: null, go: go(a.target.to, a.target.search) };
}
