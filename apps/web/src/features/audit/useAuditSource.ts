import { useEffect, useMemo, useState } from 'react';
import { useApi, useSession } from '../../app/public';
import { createHttpAuditSource, type AuditSource } from './source';

let demoSource: AuditSource | null = null;

/**
 * The source of the page: the HTTP one. In `vite --mode demo` (development only) the fake one is loaded on demand; in a production
 * build the condition is a constant `false`, the dynamic import is removed and the fake data is not in the bundle.
 * null: the demo source is still loading.
 */
export function useAuditSource(): AuditSource | null {
  const api = useApi();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const http = useMemo(() => createHttpAuditSource(api, orgId), [api, orgId]);
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [demo, setDemo] = useState<AuditSource | null>(demoSource);
  useEffect(() => {
    if (!demoMode || demoSource !== null) return undefined;
    let alive = true;
    void import('./fake').then((m) => {
      demoSource ??= m.createFakeAuditSource({ now: Date.now });
      if (alive) setDemo(demoSource);
    });
    return () => { alive = false; };
  }, [demoMode]);
  return demoMode ? demo : http;
}
