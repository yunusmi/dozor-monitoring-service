import { createContext, useContext, useSyncExternalStore } from 'react';

/** wide: sidebar (>= 1200px); rail: icon rail (768-1199px); narrow: top bar + drawer (< 768px). Breakpoints of README "Оболочки экранов". */
export type Layout = 'wide' | 'rail' | 'narrow';

export const WIDE_QUERY = '(min-width: 1200px)';
export const RAIL_QUERY = '(min-width: 768px)';

function matches(query: string): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(query).matches;
}

function subscribe(listener: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const lists = [window.matchMedia(WIDE_QUERY), window.matchMedia(RAIL_QUERY)];
  for (const l of lists) l.addEventListener('change', listener);
  return () => { for (const l of lists) l.removeEventListener('change', listener); };
}

function snapshot(): Layout {
  // Without matchMedia (very old browsers, some test environments) the full layout is the safe choice.
  if (typeof window.matchMedia !== 'function') return 'wide';
  if (matches(WIDE_QUERY)) return 'wide';
  return matches(RAIL_QUERY) ? 'rail' : 'narrow';
}

export function useLayout(): Layout {
  return useSyncExternalStore(subscribe, snapshot, () => 'wide');
}

/** Where a feature's sticky incident actions go in the narrow layout (see BottomSlot). */
export interface ShellSlot {
  readonly layout: Layout;
  readonly element: HTMLElement | null;
}

export const ShellSlotContext = createContext<ShellSlot>({ layout: 'wide', element: null });

export function useShellSlot(): ShellSlot {
  return useContext(ShellSlotContext);
}
