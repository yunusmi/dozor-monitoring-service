import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../app/public';
import { createHttpAgentsSource, type AgentsSource } from './source';

let demoSource: AgentsSource | null = null;

/**
 * The source of the page: the HTTP one. In `vite --mode demo` (development only) the backend does not exist yet, so the fake one is
 * loaded on demand. In a production build the condition is a constant `false`, the dynamic import is removed and the fake data is
 * not in the bundle. null: the demo source is still loading.
 */
export function useAgentsSource(): AgentsSource | null {
  const api = useApi();
  const http = useMemo(() => createHttpAgentsSource(api), [api]);
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [demo, setDemo] = useState<AgentsSource | null>(demoSource);
  useEffect(() => {
    if (!demoMode || demoSource !== null) return undefined;
    let alive = true;
    void import('./fake').then((m) => {
      demoSource ??= m.createFakeAgentsSource();
      if (alive) setDemo(demoSource);
    });
    return () => { alive = false; };
  }, [demoMode]);
  return demoMode ? demo : http;
}
