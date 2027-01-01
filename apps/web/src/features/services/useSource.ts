import { useEffect, useMemo, useState } from 'react';
import { useApi, useSession } from '../../app/public';
import { createHttpLatestResultSource } from '../checks/allSource';
import { createHttpServicesSource, type ServicesSource } from './source';

// Demo data (import.meta.env.DOZOR_DEMO_DATA, app/demo/env.d.ts: `vite --mode demo` or the public demo build) has no API: the fake source is loaded instead; a production build drops the branch and the import.

// one fake per set of environments, shared by the three screens, so that a service created in the wizard shows in the list
const demoSources = new Map<string, Promise<ServicesSource>>();

/** The fake of the demo for one set of environments (the search of the demo reads it too, features/search/fake.ts). */
export function loadDemoServices(envs: readonly { readonly id: string; readonly key: string }[]): Promise<ServicesSource> {
  const key = envs.map((e) => e.id).join(',');
  let found = demoSources.get(key);
  if (found === undefined) {
    found = import('./fake').then((m) => m.createFakeServicesSource(undefined, { envs }));
    demoSources.set(key, found);
  }
  return found;
}

/** The source of the screens: HTTP in the app, the fake in demo mode (null for a moment while it loads). */
export function useServicesSource(): ServicesSource | null {
  const api = useApi();
  const { company } = useSession();
  // K4 reads the certificates from the results of the checks, the same read as G1 and K1 (features/checks)
  const http = useMemo((): ServicesSource => ({ ...createHttpServicesSource(api), ...createHttpLatestResultSource(api) }), [api]);
  const [demo, setDemo] = useState<ServicesSource | null>(null);
  const envs = company?.environments;
  useEffect(() => {
    if (!import.meta.env.DOZOR_DEMO_DATA) return undefined;
    let alive = true;
    void loadDemoServices(envs ?? []).then((s) => { if (alive) setDemo(s); });
    return () => { alive = false; };
  }, [envs]);
  return import.meta.env.DOZOR_DEMO_DATA ? demo : http;
}
