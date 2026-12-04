import { useEffect, useMemo, useState } from 'react';
import { useApi, useSession } from '../../app/public';
import { createHttpPostmortemSource, type PostmortemSource } from './source';

/** Demo mode (`vite --mode demo`) has no API: it brings the fake source. Both conditions start with DEV, so a production build drops the branch and the import. */
const DEMO = import.meta.env.DEV && import.meta.env.MODE === 'demo';

let demoSource: Promise<PostmortemSource> | null = null;
function loadDemo(): Promise<PostmortemSource> {
  demoSource ??= import('./fake').then((m) => m.createFakePostmortemSource());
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
    if (!DEMO) return undefined;
    let alive = true;
    void loadDemo().then((source) => { if (alive) setDemo(source); });
    return () => { alive = false; };
  }, []);
  return DEMO ? demo : http;
}
