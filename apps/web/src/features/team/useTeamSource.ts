import { useEffect, useMemo, useState } from 'react';
import { useApi, useSession } from '../../app/public';
import { createHttpTeamSource, type TeamSource } from './source';

let demoSource: TeamSource | null = null;

/**
 * The source of a page: the HTTP one. In `vite --mode demo` (development only) the backend does not exist yet, so the fake one is
 * loaded on demand; one in-memory company is shared by both screens. In a production build the condition is a constant `false`, the
 * dynamic import is removed and the fake data is not in the bundle. null: the demo source is still loading.
 */
export function useTeamSource(): TeamSource | null {
  const api = useApi();
  const { company } = useSession();
  const orgId = company?.id ?? '';
  const http = useMemo(() => createHttpTeamSource(api, orgId), [api, orgId]);
  const demoMode = import.meta.env.DEV && import.meta.env.MODE === 'demo';
  const [demo, setDemo] = useState<TeamSource | null>(demoSource);
  useEffect(() => {
    if (!demoMode || demoSource !== null) return undefined;
    let alive = true;
    void import('./fake').then((m) => {
      demoSource ??= m.createFakeTeamSource();
      if (alive) setDemo(demoSource);
    });
    return () => { alive = false; };
  }, [demoMode]);
  return demoMode ? demo : http;
}
