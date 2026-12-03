import { useMemo } from 'react';
import { useApi } from '../../app/public';
import { createFakeAuthSource } from './fake';
import { createHttpAuthSource, type AuthSource } from './source';

let demoSource: AuthSource | null = null;

function getDemoAuthSource(): AuthSource {
  demoSource ??= createFakeAuthSource();
  return demoSource;
}

/** In dev demo mode (`vite --mode demo`), serves fake auth responses; in production, only HTTP source is bundled. */
export function useAuthSource(): AuthSource {
  const api = useApi();
  return useMemo(() => {
    if (import.meta.env.DEV && import.meta.env.MODE === 'demo') {
      return getDemoAuthSource();
    }
    return createHttpAuthSource(api);
  }, [api]);
}
