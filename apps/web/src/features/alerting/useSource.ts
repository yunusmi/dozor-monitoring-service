import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../app/public';
import { createHttpAlertingSource, type AlertingSource } from './source';

// Demo data (import.meta.env.DOZOR_DEMO_DATA, app/demo/env.d.ts: `vite --mode demo` or the public demo build) has no API: the fake source is loaded instead; a production build drops the branch and the import.

/** The source of the app (HTTP) or, in demo mode, the fake one (null until it is loaded). */
export function useAlertingSource(): AlertingSource | null {
  const api = useApi();
  const http = useMemo(() => createHttpAlertingSource(api), [api]);
  const [demo, setDemo] = useState<AlertingSource | null>(null);
  useEffect(() => {
    if (!import.meta.env.DOZOR_DEMO_DATA) return;
    let alive = true;
    void import('./fake').then((m) => { if (alive) setDemo(m.createFakeAlertingSource({ delayMs: 200 })); });
    return () => { alive = false; };
  }, []);
  return import.meta.env.DOZOR_DEMO_DATA ? demo : http;
}
