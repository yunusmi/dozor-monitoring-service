import { useEffect, useSyncExternalStore } from 'react';
import type { ErrorPageTextKey } from '@dozor/ui/error-page';

/**
 * The tab title names the reason of an error page (ERRORS.md "Доступность": «Страница не найдена · Dozor»). A page that shows an error
 * registers its reason here while it is on screen; the router's title (app/router/title.ts) prefers it to the title of the route.
 * The last page that opened wins; each one removes only its own entry.
 */
type TabKey = Extract<ErrorPageTextKey, `tab${string}`> | 'noCompanyTitle';

let entries: ReadonlyArray<{ readonly id: number; readonly key: TabKey }> = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function current(): TabKey | null {
  return entries.at(-1)?.key ?? null;
}

/** Registers the reason while the calling component is mounted; `null` registers nothing. */
export function useErrorTitle(key: TabKey | null): void {
  useEffect(() => {
    if (key === null) return undefined;
    const id = nextId++;
    entries = [...entries, { id, key }];
    emit();
    return () => {
      entries = entries.filter((e) => e.id !== id);
      emit();
    };
  }, [key]);
}

/** The reason of the error page on screen, or null. */
export function useCurrentErrorTitle(): TabKey | null {
  return useSyncExternalStore(subscribe, current, () => null);
}
