import { useRouterState } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { safeNextPath } from '../router/guards';

const storageKey = 'dozor.settings.return';

// Bind the saved path to the settings history entry. A reload keeps its key,
// a direct visit (even in a tab with copied session storage) gets a new one.
function restore(scope: string, key?: string): string {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    if (key && Array.isArray(saved) && saved[0] === scope && saved[1] === key) {
      return safeNextPath(saved[2]) ?? '/';
    }
  } catch { /* Storage may be disabled. */ }
  return '/';
}

export function useSettingsReturn(settings: boolean, scope: string, ready: boolean): string {
  const { href, state } = useRouterState({ select: (s) => s.location });
  const key = state.__TSR_key;
  const [last, setLast] = useState(() => ({ scope, path: settings ? restore(scope, key) : '/' }));
  const target = last.scope === scope ? last.path : '/';

  useEffect(() => {
    const path = ready && !settings ? safeNextPath(href) ?? '/' : target;
    if (last.scope !== scope || last.path !== path) setLast({ scope, path });
    try {
      if (settings && ready && key && path !== '/') {
        sessionStorage.setItem(storageKey, JSON.stringify([scope, key, path]));
      } else {
        sessionStorage.removeItem(storageKey);
      }
    } catch { /* In-memory navigation still works. */ }
  }, [scope, settings, ready, key, href, last, target]);
  return target;
}
