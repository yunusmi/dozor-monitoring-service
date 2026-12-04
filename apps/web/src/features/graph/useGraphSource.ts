import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../app/public';
import { createHttpGraphSource, type GraphSource } from './source';

let demoSource: GraphSource | null = null;

/** The HTTP source; in `vite --mode demo` (development only) the fake one, loaded on demand and absent from a production build. */
export function useGraphSource(): GraphSource | null {
  const api = useApi();
  const http = useMemo(() => createHttpGraphSource(api), [api]);
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [demo, setDemo] = useState<GraphSource | null>(demoSource);
  useEffect(() => {
    if (!demoMode || demoSource !== null) return undefined;
    let alive = true;
    void import('./fake').then((m) => {
      demoSource ??= m.createFakeGraphSource();
      if (alive) setDemo(demoSource);
    });
    return () => { alive = false; };
  }, [demoMode]);
  return demoMode ? demo : http;
}
