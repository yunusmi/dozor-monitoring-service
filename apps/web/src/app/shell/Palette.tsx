import { Dialog } from '@dozor/ui/dialog';
import { Input } from '@dozor/ui/input';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { appMessages } from '../i18n/app-messages';
import { useRefT } from '../i18n/useRefT';
import { canAccess, canWithRole } from '../session/access';
import { useRegistry, useSessionState } from '../services';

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
  const results = useMemo(() => filterItems(items, query), [items, query]);
  const active = results[Math.min(index, Math.max(0, results.length - 1))];

  // closed from outside (Ctrl+K again, a route change): the next opening starts empty
  useEffect(() => {
    if (!open) {
      setQuery('');
      setIndex(0);
    }
  }, [open]);
  // the active option stays visible in a long list
  const activeId = active === undefined ? undefined : `${listId}-${active.id}`;
  useEffect(() => {
    if (activeId !== undefined) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  const close = (): void => {
    setQuery('');
    setIndex(0);
    onClose();
  };
  const choose = (item: PaletteItem): void => {
    close();
    item.run();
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
        onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
        onKeyDown={onKeyDown}
      />
      <ul id={listId} role="listbox" aria-label={t('paletteTitle')} className="app-palette-list">
        {results.map((item) => (
          <li
            key={item.id}
            id={`${listId}-${item.id}`}
            role="option"
            aria-selected={item === active}
            className="app-palette-item"
            onMouseEnter={() => { setIndex(results.indexOf(item)); }}
            onClick={() => { choose(item); }}
          >
            {item.label}
          </li>
        ))}
      </ul>
      <p role="status" className="app-palette-status dz-text-muted">
        {results.length === 0 ? t('paletteEmpty') : t('paletteResults', { count: results.length })}
      </p>
    </Dialog>
  );
}
