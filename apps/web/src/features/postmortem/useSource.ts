import { useEffect, useMemo, useState } from 'react';
import { useApi, useSession } from '../../app/public';
import { loadDemoIncidents } from '../incidents/useSource';
import { createHttpPostmortemSource, type PostmortemSource } from './source';

// Demo data (import.meta.env.DOZOR_DEMO_DATA, app/demo/env.d.ts: `vite --mode demo` or the public demo build) has no API: the fake source is loaded instead; a production build drops the branch and the import.

let demoSource: Promise<PostmortemSource> | null = null;
/** The fake of the demo, one per session; it is given the incidents demo fake, so a save sets `has_postmortem` there and the incident page shows the link. */
export function loadDemoPostmortem(): Promise<PostmortemSource> {
  demoSource ??= Promise.all([import('./fake'), loadDemoIncidents()]).then(([m, incidents]) => m.createFakePostmortemSource({ incidents }));
  return demoSource;
}

/** The source of the postmortem: the HTTP one, or the fake in demo mode. null while the demo source loads. */
export function usePostmortemSource(): PostmortemSource | null {
  const api = useApi();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const http = useMemo(() => createHttpPostmortemSource(api, orgId), [api, orgId]);
  const [demo, setDemo] = useState<PostmortemSource | null>(null);
  useEffect(() => {
    if (!import.meta.env.DOZOR_DEMO_DATA) return undefined;
    let alive = true;
    void loadDemoPostmortem().then((source) => { if (alive) setDemo(source); });
    return () => { alive = false; };
  }, []);
  return import.meta.env.DOZOR_DEMO_DATA ? demo : http;
}
