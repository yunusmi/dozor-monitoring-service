import { useEffect, useState } from 'react';
import { counterTitle } from './alerts';

// "(N) <page title>" (M13 mockup). Two parts of the shell count: the open incidents (the live favicon, favicon.tsx) and the M13 desktop
// alerts (DesktopAlerts.tsx). Each owning its own observer would make them rewrite each other's title for ever, so ONE observer here
// writes the larger of the counts, whoever sets the title later (the route effects do on every navigation).
const counts = new Map<symbol, number>();
let observer: MutationObserver | null = null;

function total(): number {
  let n = 0;
  for (const c of counts.values()) n = Math.max(n, c);
  return n;
}

function apply(): void {
  const want = counterTitle(document.title, total());
  if (document.title !== want) document.title = want;
}

function refresh(): void {
  const n = total();
  if (n > 0 && observer === null) {
    observer = new MutationObserver(apply);
    observer.observe(document.head, { subtree: true, childList: true, characterData: true });
  } else if (n === 0 && observer !== null) {
    observer.disconnect();
    observer = null;
  }
  apply();
}

/** Puts this caller's count in front of the title while it is > 0; the plain title comes back when nobody counts any more. */
export function useTitleCounter(count: number): void {
  const [key] = useState(() => Symbol('title-counter'));
  useEffect(() => {
    if (!(count > 0)) return undefined;
    counts.set(key, count);
    refresh();
    return () => {
      counts.delete(key);
      refresh();
    };
  }, [key, count]);
}
