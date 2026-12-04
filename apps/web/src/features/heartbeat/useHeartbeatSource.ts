import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../app/public';
import { createHttpHeartbeatSource, type HeartbeatSource } from './source';

let demoSource: HeartbeatSource | null = null;

/** The HTTP source; in `vite --mode demo` (development only) the fake one, loaded on demand and absent from a production build. */
export function useHeartbeatSource(): HeartbeatSource | null {
  const api = useApi();
  const http = useMemo(() => createHttpHeartbeatSource(api), [api]);
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [demo, setDemo] = useState<HeartbeatSource | null>(demoSource);
  useEffect(() => {
    if (!demoMode || demoSource !== null) return undefined;
    let alive = true;
    void import('./fake').then((m) => {
      demoSource ??= m.createFakeHeartbeatSource();
      if (alive) setDemo(demoSource);
    });
    return () => { alive = false; };
  }, [demoMode]);
  return demoMode ? demo : http;
}
