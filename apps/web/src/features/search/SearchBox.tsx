import { Banner } from '@dozor/ui/banner';
import { Button } from '@dozor/ui/button';
import { EmptyState } from '@dozor/ui/empty-state';
import { Input } from '@dozor/ui/input';
import { Tag } from '@dozor/ui/tag';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/ssr/MagnifyingGlass';
import { Warning } from '@phosphor-icons/react/dist/ssr/Warning';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { ListEmpty, useSession } from '../../app/public';
import { messages } from './messages';
import type { SearchSource } from './source';
import { ICONS } from './icons';
import { GROUP_ORDER, GROUP_TITLE, useSearchRows, type Row } from './useSearchRows';
import './search.css';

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

/** X6. A combobox with a grouped listbox: the focus stays in the field, arrows move `aria-activedescendant`. */
export function SearchBox({ source, debounceMs = 200, autoFocus = false, onEscape, onChosen }: SearchBoxProps) {
  const t = messages.useT();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  // X7 "Сбросить фильтры": the only filter of the search is the chosen environment; reset, it searches every environment of the member
  const [everywhere, setEverywhere] = useState(false);
  const { environment } = useSession();
  const { term, envId, rows, result, settled, failed } = useSearchRows(source, query, debounceMs, everywhere);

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
                aria-disabled={settled ? undefined : true}
                className="search-item"
                onMouseMove={() => { setIndex(rows.indexOf(row)); }}
                // keep the focus in the field: the click must not blur it before the row is chosen
                onMouseDown={(e) => { e.preventDefault(); }}
                // a mouse click on a row of an older query does nothing, like Enter (the rows may be about to be replaced)
                onClick={() => { if (settled) choose(row); }}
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
      {everywhere && environment !== null && (
        <p className="search-status search-scope dz-text-muted">
          {t('scopeEvery')}{' '}
          <Button variant="ghost" onClick={() => { setEverywhere(false); inputRef.current?.focus(); }}>{t('scopeBack', { env: environment.name })}</Button>
        </p>
      )}
      {settled && rows.length === 0 && !failed && (
        <div className="search-empty">
          {envId !== null ? (
            // X7: the environment filter hides the rest; its one step searches every environment of the member
            <ListEmpty kind="search" onAction={() => { setEverywhere(true); inputRef.current?.focus(); }} />
          ) : (
            // nothing is filtered any more: the same title, no step to offer, and the honest hint instead of "reset the filters"
            <EmptyState className="search-empty-state" icon={<MagnifyingGlass size={30} />} titleLevel={2} title={t('emptyTitle')} description={t('nothingHintAll')} />
          )}
        </div>
      )}
    </div>
  );
}
