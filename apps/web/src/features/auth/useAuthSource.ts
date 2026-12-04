import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../app/public';
import { createHttpAuthSource, type AuthSource } from './source';

let demoSource: AuthSource | null = null;

/**
 * The source of a page: the HTTP one. In `vite --mode demo` (development only) the fake one is loaded on demand (dynamic import,
 * like features/team): in a production build the condition is a constant `false`, the import is removed and the fake data is not in
 * the bundle. null: the demo source is still loading.
 */
export function useAuthSource(): AuthSource | null {
  const api = useApi();
  const http = useMemo(() => createHttpAuthSource(api), [api]);
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [demo, setDemo] = useState<AuthSource | null>(demoSource);
  useEffect(() => {
    if (!demoMode || demoSource !== null) return undefined;
    let alive = true;
    void import('./fake').then((m) => {
      demoSource ??= m.createFakeAuthSource();
      if (alive) setDemo(demoSource);
    });
    return () => { alive = false; };
  }, [demoMode]);
  return demoMode ? demo : http;
}
