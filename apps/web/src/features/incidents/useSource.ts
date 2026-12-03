import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../app/public';
import { createHttpIncidentsSource, type IncidentsSource } from './source';

/** Demo mode (`vite --mode demo`) has no API: it brings the fake source. Both conditions start with DEV, so a production build drops the branch and the import. */
const DEMO = import.meta.env.DEV && import.meta.env.MODE === 'demo';

let demoSource: Promise<IncidentsSource> | null = null;
function loadDemo(): Promise<IncidentsSource> {
  // one fake for the whole demo session, so the list and every incident page see the same data (the badge is off in demo mode)
  demoSource ??= import('./fake').then((m) => m.createFakeIncidentsSource());
  return demoSource;
}

/** The source of the incidents: the HTTP one, or the fake in demo mode. null while the demo source loads. */
export function useIncidentsSource(): IncidentsSource | null {
  const api = useApi();
  const http = useMemo(() => createHttpIncidentsSource(api), [api]);
  const [demo, setDemo] = useState<IncidentsSource | null>(null);
  useEffect(() => {
    if (!DEMO) return undefined;
    let alive = true;
    void loadDemo().then((source) => { if (alive) setDemo(source); });
    return () => { alive = false; };
  }, []);
  return DEMO ? demo : http;
}
