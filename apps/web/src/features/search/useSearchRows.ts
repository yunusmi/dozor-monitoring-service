import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { isAbort, queryKey, useSession } from '../../app/public';
import { offeredActions, type SearchAction } from './actions';
import { messages } from './messages';
import { hitPath, type SearchHit, type SearchKind, type SearchSource } from './source';

export type GroupId = SearchKind | 'action';
export const GROUP_ORDER: readonly GroupId[] = ['service', 'incident', 'check', 'schedule', 'action'];
export const GROUP_TITLE = { service: 'groupService', incident: 'groupIncident', check: 'groupCheck', schedule: 'groupSchedule', action: 'groupAction' } as const;

export interface Row {
  readonly id: string;
  readonly group: GroupId;
  readonly label: string;
  readonly hint: string | null;
  readonly go: () => void;
}

export function useDebounced<T>(value: T, ms: number): T {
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

/**
 * The data of X6 for one typed text, shared by the page and the palette: the debounced request, the rows in the order they are shown
 * (grouped), and whether the rows answer exactly the text in the field (`settled`). A row of an unsettled list must not be opened.
 * `everyEnvironment`: the environment filter is reset (X7 "Сбросить фильтры"): every environment the member may see, as when none is chosen.
 */
export function useSearchRows(source: SearchSource, query: string, debounceMs: number, everyEnvironment = false) {
  const t = messages.useT();
  const navigate = useNavigate();
  const { company, environment } = useSession();
  const text = query.trim();
  const term = useDebounced(text, debounceMs);
  const envId = everyEnvironment ? null : (environment?.id ?? null);

  const result = useQuery({
    queryKey: queryKey({ orgId: company?.id ?? '', envId }, 'search', term),
    queryFn: ({ signal }) => source.search({ query: term, envId, signal }),
    enabled: term !== '',
    placeholderData: keepPreviousData,
    // an abort of the previous keystroke is not a failure; anything else is shown with a retry
    retry: (count, error) => !isAbort(error) && count < 1,
  });
  const settled = term !== '' && term === text && !result.isFetching;
  const failed = result.isError && !isAbort(result.error);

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

  return { term, text, envId, rows, result, settled, failed };
}

function actionRow(a: SearchAction, label: string, go: (to: string, search?: Readonly<Record<string, string>>) => () => void): Row {
  return { id: `action:${a.id}`, group: 'action', label, hint: null, go: go(a.target.to, a.target.search) };
}
