import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../app/public';
import { createHttpAlertingSource, type AlertingSource } from './source';

/** Demo mode (`vite --mode demo`) has no API: it brings the fake source. A production build never reaches that branch. */
const DEMO = import.meta.env.DEV && import.meta.env.MODE === 'demo';

/** The source of the app (HTTP) or, in demo mode, the fake one (null until it is loaded). */
export function useAlertingSource(): AlertingSource | null {
  const api = useApi();
  const http = useMemo(() => createHttpAlertingSource(api), [api]);
  const [demo, setDemo] = useState<AlertingSource | null>(null);
  useEffect(() => {
    if (!DEMO) return;
    let alive = true;
    void import('./fake').then((m) => { if (alive) setDemo(m.createFakeAlertingSource({ delayMs: 200 })); });
    return () => { alive = false; };
  }, []);
  return DEMO ? demo : http;
}
