import { useEffect, useSyncExternalStore } from 'react';

/**
 * The tab title names the reason of an error page (ERRORS.md "Доступность": «Страница не найдена · Dozor»). A page that shows an error
 * registers its reason here, already in the current language, while it is on screen; the router's title (app/router/title.ts) prefers
 * it to the title of the route. The words stay in the chunk of the pages, not in the first load. The last page that opened wins; each
 * one removes only its own entry.
 */
let entries: ReadonlyArray<{ readonly id: number; readonly title: string }> = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function current(): string | null {
  return entries.at(-1)?.title ?? null;
}

/** Registers the reason while the calling component is mounted; `null` registers nothing. */
export function useErrorTitle(title: string | null): void {
  useEffect(() => {
    if (title === null) return undefined;
    const id = nextId++;
    entries = [...entries, { id, title }];
    emit();
    return () => {
      entries = entries.filter((e) => e.id !== id);
      emit();
    };
  }, [title]);
}

/** The reason of the error page on screen, or null. */
export function useCurrentErrorTitle(): string | null {
  return useSyncExternalStore(subscribe, current, () => null);
}
