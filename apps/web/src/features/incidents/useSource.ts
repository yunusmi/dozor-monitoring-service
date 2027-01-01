import { useEffect, useMemo, useState } from 'react';
import { useApi } from '../../app/public';
import { createHttpIncidentsSource, type IncidentsSource } from './source';

// Demo data (import.meta.env.DOZOR_DEMO_DATA, app/demo/env.d.ts: `vite --mode demo` or the public demo build) has no API: the fake source is loaded instead; a production build drops the branch and the import.

/** What the demo needs of the fake (fake.ts FakeIncidents); no static import of fake.ts here, so a production build never carries it. */
type DemoIncidents = IncidentsSource & { savePostmortem(id: string): void };

let demoSource: Promise<DemoIncidents> | null = null;
/**
 * The fake of the demo: one for the whole demo session, so the list and every incident page see the same data (the badge is off in
 * demo mode). The postmortem demo gets it too (postmortem/useSource.ts): a saved postmortem sets `has_postmortem` here, so the link shows.
 */
export function loadDemoIncidents(): Promise<DemoIncidents> {
  demoSource ??= import('./fake').then((m) => m.createFakeIncidentsSource());
  return demoSource;
}

/** The source of the incidents: the HTTP one, or the fake in demo mode. null while the demo source loads. */
export function useIncidentsSource(): IncidentsSource | null {
  const api = useApi();
  const http = useMemo(() => createHttpIncidentsSource(api), [api]);
  const [demo, setDemo] = useState<IncidentsSource | null>(null);
  useEffect(() => {
    if (!import.meta.env.DOZOR_DEMO_DATA) return undefined;
    let alive = true;
    void loadDemoIncidents().then((source) => { if (alive) setDemo(source); });
    return () => { alive = false; };
  }, []);
  return import.meta.env.DOZOR_DEMO_DATA ? demo : http;
}
