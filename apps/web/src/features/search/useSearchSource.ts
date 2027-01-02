import { useMemo } from 'react';
import { useApi, useSession } from '../../app/public';
import { createHttpSearchSource, type SearchSource } from './source';

/**
 * The source of the /search page and of the palette: HTTP in the app. With demo data (import.meta.env.DOZOR_DEMO_DATA, app/demo/env.d.ts)
 * it searches the demo's own fakes (fake.ts createDemoSearchSource), loaded on the first search; a production build drops the branch and
 * the import.
 */
export function useSearchSource(): SearchSource {
  const api = useApi();
  const { company } = useSession();
  const envs = company?.environments;
  return useMemo((): SearchSource => {
    if (!import.meta.env.DOZOR_DEMO_DATA) return createHttpSearchSource(api);
    const demo = import('./fake').then((m) => m.createDemoSearchSource(envs ?? []));
    return { search: async (request) => (await demo).search(request) };
  }, [api, envs]);
}
