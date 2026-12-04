import { useEffect, useMemo, useState } from 'react';
import { useApi, useSession } from '../../app/public';
import { createHttpCompanySource, type CompanySource } from './source';

let demoSource: CompanySource | null = null;

/**
 * The source of the page: the HTTP one. In `vite --mode demo` (development only) the backend does not exist yet, so the fake one is
 * loaded on demand. In a production build the condition is a constant `false`, the dynamic import is removed and the fake data is not
 * in the bundle. null: the demo source is still loading.
 */
export function useCompanySource(): CompanySource | null {
  const api = useApi();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const http = useMemo(() => createHttpCompanySource(api, orgId), [api, orgId]);
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [demo, setDemo] = useState<CompanySource | null>(demoSource);
  useEffect(() => {
    if (!demoMode || demoSource !== null) return undefined;
    let alive = true;
    void import('./fake').then((m) => {
      demoSource ??= m.createFakeCompanySource();
      if (alive) setDemo(demoSource);
    });
    return () => { alive = false; };
  }, [demoMode]);
  return demoMode ? demo : http;
}
